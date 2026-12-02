import * as THREE from 'three';
import { SkyModel } from './SkyModel.js';
import { SkyDome } from './SkyDome.js';
import { Clouds } from './Clouds.js';
import { Precipitation } from './Precipitation.js';
import { Lightning } from './Lightning.js';
import { Weather, WEATHER_TYPES } from './Weather.js';
import { ShadowCache } from './ShadowCache.js';
import { AgeLook } from './AgeLooks.js';
import { noise1, smoothstep, mulberry32, approach, flashEnv } from './util.js';
import { geoWrapOn, geoDist } from '../../world/geo.js';

// Atmosphere: sun / moon / sky lighting, camera-fitted stable shadows, the
// procedural sky, clouds and cloud shadows, day-night cycle, weather visuals
// and state, lightning, and the per-frame "look" parameters consumed by the
// render pipeline's post-processing.
//
// PUBLIC CONTRACT
//   game.atmosphere.setWeather(type, intensity = 1, duration = null)
//       type: 'clear' | 'rain' | 'storm' | 'snow' | 'fog'; duration in game
//       seconds (null = until changed). Transitions ease in over a few seconds.
//   game.atmosphere.strike(x, z, opts?)  draws a lightning bolt + flash at a
//       world position. opts: { sound = true, intensity = 1 }. No gameplay
//       damage (the caller applies it).
//   game.atmosphere.flashAt(v, x?, z?)  a sky flash raised by another module
//       (a lightning strike the disasters draw). It lasts under 0.2 s of real
//       time, and its strength is capped by zoom (about 0.02 below 60 tiles)
//       and by where it lands (none for a strike off screen and far away).
//   game.atmosphere.weather   the Weather state object (type, intensity, mix)
//   game.settings.autoWeather  (default true) lets weather change by itself.
//
// game.env (written every frame, read by everyone). All colours linear.
//   DIRECT LIGHT (use these for diffuse sun terms, specular glints, ice):
//     lightDir    direction TO the current key light (sun by day, moon by
//                 night; elevation clamped >= ~10deg)
//     lightColor  key light colour x intensity, in three.js punctual-light
//                 units (~3.3 at clear noon, ~0.5 under storm, ~0.6 moon).
//                 Already reduced by overcast / storm / fog.
//     sunColor    sun-only colour x relative strength (1 = clear noon; 0 at
//                 night; drops with overcast). Legacy: sunColor * daylight.
//     cloudShadow {texture, params: Vector4(offX, offZ, 1/scale, strength)}
//                 multiply DIRECT light by 1 - strength * texture.r at
//                 uv = (worldXZ + off) * (1/scale). Not applied in post.
//   SKY / AMBIENT (radiance, use for reflections and fill):
//     skyColor    zenith radiance       horizonColor  horizon radiance
//     fogColor    haze colour toward the horizon (also scene.background)
//     ambientColor hemisphere sky irradiance (colour x intensity)
//   OTHER: sunDir (true sun, kept >= ~2deg up), daylight (0 night .. 1 day,
//   dimmed by overcast), sunDay (the same before cloud dims it), night,
//   golden (golden-hour 0..1), moonDir,
//   sunIntensity, weather {type, intensity}, wind {x, z, strength} (gusty),
//   lightning (flash 0..1; others may raise it, it is merged), wetness,
//   snowCover, mist, cloudCover, overcast.

const UP = new THREE.Vector3(0, 1, 0);

export class Atmosphere {
  constructor(game) {
    this.game = game;
    const scene = game.scene;
    if (game.settings.autoWeather === undefined) game.settings.autoWeather = true;
    scene.background = new THREE.Color(0x0b1424);
    scene.fog = null;

    this.model = new SkyModel();
    this.weather = new Weather(game);
    this.rng = mulberry32(((game.params.seed || 1) * 2654435761) >>> 0);

    // ---- lights ------------------------------------------------------------
    this.hemi = new THREE.HemisphereLight(0xcfe6ff, 0x5a4a32, 0.9);
    scene.add(this.hemi);

    const key = new THREE.DirectionalLight(0xfff1dc, 3);
    key.name = 'key-light';
    key.castShadow = true;
    const sm = game.pipeline?.tier?.shadowMap || 2048;
    key.shadow.mapSize.set(sm, sm);
    key.shadow.bias = -0.0002;
    key.shadow.normalBias = 0.05;
    scene.add(key);
    scene.add(key.target);
    this.key = key;
    this.sun = key; // legacy alias

    // lightning flash: a second (shadowless) directional light, normally off
    this.flashLight = new THREE.DirectionalLight(0xcfe0ff, 0);
    scene.add(this.flashLight);
    scene.add(this.flashLight.target);
    // lightning impact pool light (always present, intensity 0 at rest, so
    // the light count never changes and no material recompiles)
    this.strikeLight = new THREE.PointLight(0xd2d6ff, 0, 40, 1);
    this.strikeLight.castShadow = false;
    scene.add(this.strikeLight);
    this._strikeGlow = 0;

    // ---- sky, clouds, precipitation, lightning --------------------------
    this.sky = new SkyDome(this);
    this.clouds = new Clouds(this);
    this.precip = new Precipitation(this);
    this.lightning = new Lightning(this);
    this.shadowCache = new ShadowCache(this);

    // ---- env extras ----------------------------------------------------
    const env = game.env;
    env.night = 0;
    env.moonDir = new THREE.Vector3(0, 1, 0);
    env.lightDir = new THREE.Vector3(0, 1, 0);
    env.lightColor = new THREE.Color(1, 1, 1);
    env.sunIntensity = 3;
    env.skyColor = new THREE.Color();
    env.horizonColor = new THREE.Color();
    env.fogColor = new THREE.Color();
    env.ambientColor = new THREE.Color();
    env.wetness = 0;
    env.snowCover = 0;
    env.mist = 0;
    env.cloudCover = 0;
    env.overcast = 0;
    env.golden = 0;
    if (!env.weather) env.weather = { type: 'clear', intensity: 0 };
    if (!env.wind) env.wind = { x: 0.8, z: 0.35, strength: 0.35 };

    // ---- post-processing look parameters (read by RenderPipeline) ----------
    this.post = {
      sky: this.sky.uniforms,
      exposure: 1,
      shadowTint: new THREE.Vector3(),
      highTint: new THREE.Vector3(),
      midTint: new THREE.Vector3(),
      // the age's share of the grade, kept off snow, ice and blue water (GradeEffect)
      ageMid: new THREE.Vector3(),
      ageShd: new THREE.Vector3(),
      moonSea: new THREE.Color(),
      edgeFog: new THREE.Vector4(0, 22, 0, 0.5),
      wet: 0,
      lightDir: new THREE.Vector3(0, 1, 0),
      lightColor: new THREE.Color(),
      flash: new THREE.Vector3(),
      grade: new THREE.Vector4(1.08, 0.15, 1.05, 0.45),
      vignette: new THREE.Vector4(0.3, 0.42, 1.0, 0),
      vignetteColor: new THREE.Color(0.3, 0.25, 0.32),
      haze: new THREE.Vector4(300, 0.003, 0.02, 1),
      mist: new THREE.Vector4(0, 0.4, 0, 0.9),
      mistColor: new THREE.Color(),
      cloud: new THREE.Vector4(),
      cloudTex: null,
      fogColor: new THREE.Color(),
      bloom: { threshold: 1.1, smoothing: 0.35, intensity: 0.6 },
      dof: { focus: 50, band: 0.08, ramp: 0.3, maxCoc: 0, nearBoost: 1.4 },
      ao: { radius: 2.5, intensity: 2.5, falloff: 1 },
    };

    this.ageState = { storms: 1, lightning: 1, temp: 0, night: 0, tintK: 0, tint: new THREE.Color(1, 1, 1) };
    this.ageLook = new AgeLook();
    this.ageState.look = this.ageLook.cur;
    this._ageTint = new THREE.Color(1, 1, 1);
    this._ageSnap = true; // the first frame starts in the current age
    this.weather.atm = this;
    this._windAngle = this.rng() * Math.PI * 2;
    this._boltT = 0.6;
    this._extFlash = 0;
    this._lastFlash = 0;
    this._myFlash = 0;
    // flashes run on real time: {peak, t0 (game.time.realTime)}
    this._ext = { peak: 0, t0: -1e9 };
    this._sheet = { peak: 0, t0: -1e9 };
    this._thunder = [];
    this._focus = 50;
    this._maxH = 22;
    this._maxHDirty = true;
    this._v = new THREE.Vector3();
    this._v2 = new THREE.Vector3();
    this._ray = new THREE.Ray();
    this._corners = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    this._lx = new THREE.Vector3();
    this._ly = new THREE.Vector3();
    this._lz = new THREE.Vector3();
    this._pts = [];
    for (let i = 0; i < 10; i++) this._pts.push(new THREE.Vector3());
    game.events.on('world:height', () => (this._maxHDirty = true));
    game.events.on('world:regenerated', () => (this._maxHDirty = true));
    this.update(0);
  }

  // ---- public API ---------------------------------------------------------
  setWeather(type, intensity = 1, duration = null) {
    if (!WEATHER_TYPES.includes(type)) return;
    if (type !== this.weather.type) {
      const cue = { storm: ['thunder', 0.7], rain: ['splash', 0.3], snow: ['magic', 0.45], clear: ['magic', 0.4], fog: ['magic', 0.3] }[type];
      try {
        if (cue) this.game.audio?.play?.(cue[0], { volume: cue[1] });
      } catch (e) {
        /* audio is optional */
      }
    }
    this.weather.set(type, intensity, duration);
    // a player's choice holds back auto weather for a while
    const total = this.game.time.total;
    this.weather.autoHeld = total + (duration ?? 240);
    this.weather.nextAuto = Math.max(this.weather.nextAuto, total + (duration ?? 240));
    this.game.env.weather.type = type;
  }

  // A sky flash raised by another module (the disasters' lightning strikes).
  // Real time: full for 50 ms, gone by 180 ms, no afterglow. Capped by zoom
  // (about 0.02 below 60 tiles, rising to 0.08 at the overview) and by where
  // the strike lands: full near the centre of the view, weaker toward the
  // edges, and nothing for a strike off screen and away from the target.
  // (round 32: the calamity storms' strikes fed an uncapped flash that
  // decayed per drawn frame and left a milky veil over mid-zoom views)
  flashAt(v = 1, x = null, z = null) {
    const k = v * this._flashGain(x, z);
    if (k <= 0) return;
    const now = this.game.time.realTime;
    const E = this._ext;
    if (k >= E.peak * flashEnv(now - E.t0)) {
      E.peak = k;
      E.t0 = now;
    }
  }

  _flashGain(x, z) {
    const rig = this.game.cameraRig;
    const D = rig.cur.dist;
    const cap = 0.02 + 0.06 * smoothstep(60, 160, D);
    if (x == null || z == null) return cap;
    const w = this.game.world;
    const q = this._v.set(x, w.surfaceAt(x, z), z).project(rig.camera);
    const on = q.z < 1 && Math.abs(q.x) < 1.1 && Math.abs(q.y) < 1.1 ? 1 - 0.6 * smoothstep(0.2, 1.2, Math.hypot(q.x, q.y)) : 0;
    const span = 12 + D * 0.6;
    const near = 1 - smoothstep(span * 0.5, span, geoDist(w, x, z, rig.target.x, rig.target.z));
    return cap * Math.max(on, near);
  }

  strike(x, z, opts = {}) {
    const world = this.game.world;
    const y = world.surfaceAt(x, z);
    // the channel enters from above the top edge of the frame
    const cam = this.game.cameraRig.camera;
    let top = y + 30;
    for (let h = 12; h <= 220; h += 6) {
      const p = this._v.set(x, y + h, z).project(cam);
      if (p.z > 1 || p.z < -1) break; // behind the camera / past far
      top = y + h;
      if (p.y > 1.12) break;
    }
    const bolt = this.lightning.spawn(x, y, z, { intensity: opts.intensity ?? 1, top });
    this._boltFlash(bolt, opts.sound !== false);
    if (opts.dust !== false) {
      try {
        this.game.fx?.emit?.('dust', { x, y, z }, { scale: 1.4 });
      } catch (e) {
        /* effects are optional */
      }
    }
    return bolt;
  }

  _boltFlash(bolt, sound) {
    this.strikeLight.position.set(bolt.x, bolt.y + 2.5, bolt.z);
    this._strikeBolt = bolt;
    const rig = this.game.cameraRig;
    this.flashLight.position.set(bolt.x + 10, bolt.y + 80, bolt.z + 6);
    this.flashLight.target.position.set(bolt.x, bolt.y, bolt.z);
    if (sound) {
      const d = Math.hypot(bolt.x - rig.target.x, bolt.z - rig.target.z) + rig.cur.dist * 0.3;
      this._thunder.push({
        t: 0.15 + d / 140 + this.rng() * 0.2,
        x: bolt.x,
        z: bolt.z,
        volume: THREE.MathUtils.clamp(1.15 - d / 320, 0.25, 1),
      });
    }
  }

  // ---- ages ---------------------------------------------------------------
  // Eased copy of game.age.mods: every change glides in over a few seconds.
  updateAge(dt) {
    const S = this.ageState;
    const mods = this.game.age?.mods;
    const tgt = {
      storms: mods?.storms ?? 1,
      lightning: mods?.lightning ?? 1,
      temp: mods?.temperature ?? 0,
      night: mods?.night ?? 0,
      tintK: mods?.skyTint != null ? 1 : 0,
    };
    if (mods?.skyTint != null) this._ageTint.set(mods.skyTint);
    const k = this._ageSnap ? 1 : 1 - Math.exp(-(dt || 0) * 0.7);
    this._ageSnap = false;
    for (const key of ['storms', 'lightning', 'temp', 'night', 'tintK']) S[key] += (tgt[key] - S[key]) * k;
    if (tgt.tintK) S.tint.lerp(this._ageTint, S.tintK > 0.02 ? k : 1);
    this.ageLook.setTarget(this.game.age, this.game.laws?.ageIntensity ?? 1);
    this.ageLook.ease(k);
  }

  // Tooling helper: jump straight to the current age (no easing).
  snapAge() {
    this._ageSnap = true;
  }

  // ---- loop -----------------------------------------------------------------
  tick(step) {
    // ages also ease in game time, so fast-forward and ff boots see them
    this.updateAge(Math.min(step, 0.5));
    this.weather.tick(step);
  }

  reset() {
    this._maxHDirty = true;
    this.weather.wetness = 0;
  }

  update(dt) {
    const game = this.game;
    const env = game.env;
    const rig = game.cameraRig;
    const camera = rig.camera;
    const time = game.time.realTime;
    const hour = game.time.hour;
    const W = this.weather;
    const paused = game.paused;
    const now = time; // real (wall-clock) seconds: every flash runs on it

    // ---- weather + wind --------------------------------------------------
    // light valley mist around dawn
    const dawn = smoothstep(4.6, 5.8, hour) * (1 - smoothstep(7.2, 9.0, hour));
    W.morningMist = dawn * 0.32;
    W.update(dt);
    const mix = W.mix;
    this._windAngle += (noise1(time * 0.013, 3) * 0.06 + 0.004) * dt;
    const ang = this._windAngle + noise1(time * 0.031, 5) * 0.5;
    const gust = Math.pow(0.5 + 0.5 * noise1(time * 0.42, 9), 2);
    const flutter = noise1(time * 1.7, 11) * 0.06;
    const strength = THREE.MathUtils.clamp(mix.wind * (0.72 + 0.6 * gust) + flutter * (0.3 + mix.storm), 0, 1);
    env.wind.x = Math.cos(ang);
    env.wind.z = Math.sin(ang);
    env.wind.strength = strength;

    // ---- sky model -----------------------------------------------------------
    const M = this.model;
    this.updateAge(dt);
    // the map zoom (100 to 200 tiles): the age's look and the warm grade ease
    // back there (SkyModel.applyAge, updatePost)
    this.ageState.mapK = smoothstep(100, 200, rig.cur.dist);
    M.update(hour, mix, this.ageState, game.time.season ?? 1.5);

    // ---- storms & lightning ---------------------------------------------------
    if (!paused && mix.storm > 0.3) {
      this._boltT -= dt;
      if (this._boltT <= 0) {
        this._boltT = (0.5 + this.rng() * 1.9) / Math.max(0.4, mix.storm) / Math.max(0.3, this.ageState.lightning);
        const span = 20 + rig.cur.dist * 0.75;
        const x = THREE.MathUtils.clamp(rig.target.x + (this.rng() - 0.5) * span * 1.6, 2, game.world.w - 2);
        const z = THREE.MathUtils.clamp(rig.target.z + (this.rng() - 0.65) * span * 1.4, 2, game.world.h - 2);
        // some bolts stay inside the clouds (sheet lightning): no more than
        // a faint pulse at the overview
        if (this.rng() < 0.2) {
          const v = (0.45 + this.rng() * 0.3) * (1 - 0.85 * THREE.MathUtils.smoothstep(rig.cur.dist, 35, 150));
          const S = this._sheet;
          if (v >= S.peak * flashEnv(now - S.t0)) {
            S.peak = v;
            S.t0 = now;
          }
        } else {
          this.strike(x, z, { intensity: 0.8 + this.rng() * 0.4 });
          // Occasionally a bolt lands with ground effects (ignition follows
          // the calamityLightning law inside the disasters module).
          if (this.rng() < 0.15) game.disasters?.onStrike?.(x, z);
        }
      }
    }
    for (const th of this._thunder) th.t -= dt;
    while (this._thunder.length && this._thunder[0].t <= 0) {
      const th = this._thunder.shift();
      try {
        game.audio?.play?.('thunder', { pos: { x: th.x, z: th.z }, volume: th.volume, pitch: 0.85 + this.rng() * 0.3 });
      } catch (e) {
        /* audio is optional */
      }
    }
    const bolts = this.lightning.update(dt, camera, rig.cur.dist);
    const boltFlash = bolts.flash;
    // (round 45) by day the daylight under the deck drowns much of a flash:
    // it lights the land at under half its night strength (a bolt at 30
    // tiles by day whitened the whole view into a milky veil)
    const dayFl = 1 - 0.55 * M.daylight;
    this._dayFl = dayFl;
    if (bolts.strokes > 0 && bolts.strokeW > 0.01) game.pipeline?.flash?.(0xc4ceff, 0.05 * bolts.strokeW * dayFl);
    // (round 33) every flash runs on real time, so none outlasts its strobe
    // however far apart the drawn frames come
    this._myFlash = this._sheet.peak * flashEnv(now - this._sheet.t0);
    // a flash another module wrote into env.lightning (no position known):
    // merged through flashAt, capped by zoom
    if (env.lightning > this._lastFlash + 1e-4) this.flashAt(env.lightning);
    this._extFlash = this._ext.peak * flashEnv(now - this._ext.t0);
    const flash = Math.min(1, Math.max(boltFlash, this._myFlash, this._extFlash)) * dayFl;
    env.lightning = flash;
    this._lastFlash = flash;

    // ---- lights ------------------------------------------------------------
    const key = this.key;
    key.color.copy(M.keyColor);
    key.intensity = M.keyIntensity;
    this.hemi.color.copy(M.hemiSky);
    this.hemi.groundColor.copy(M.hemiGround);
    this.hemi.intensity = M.hemiIntensity * (1 + flash * 0.6);
    this.flashLight.intensity = flash * 3.2;
    {
      const b = this._strikeBolt;
      const br = b && b.age < b.life ? this.lightning.flashBrightness(b) : 0;
      const D = rig.cur.dist;
      this.strikeLight.distance = 34 + D * 0.4;
      this.strikeLight.position.y = (b ? b.y : 0) + 6 + D * 0.06;
      this.strikeLight.intensity = br * (110 + D * 4) * this._dayFl;
    }
    this.fitShadow(camera, M.keyDir);
    game.scene.environmentIntensity = (0.62 + 0.12 * mix.overcast + 0.1 * W.wetness) * (1 - 0.35 * mix.storm);

    // ---- sky, clouds, precipitation ----------------------------------------
    this.sky.sync(M, mix, dt, time);
    this.sky.uniforms.uFlash.value = flash;
    this.sky.uniforms.uCloudOffset.value.set(this.clouds.drift.x / 900, this.clouds.drift.y / 900);
    this.clouds.update(dt, M, mix, env);
    // precipitation falls as snow over cold ground (latitude, season, age)
    const tw = game.world;
    const ti = tw.idx(tw.clampTx(Math.floor(rig.target.x)), tw.clampTy(Math.floor(rig.target.z)));
    const seasonT = [0, 0.1, -0.06, -0.3][Math.floor(game.time.season ?? 1.5) % 4];
    this.localTemp = (tw.temperature[ti] ?? 0.5) + this.ageState.temp + seasonT;
    this.precip.update(dt, time, mix, env, M, this.localTemp);

    // ---- env -------------------------------------------------------------------
    env.sunDir.copy(M.sunDir);
    if (env.sunDir.y < 0.035) {
      const h = Math.hypot(env.sunDir.x, env.sunDir.z) || 1;
      const k = Math.sqrt(1 - 0.035 * 0.035) / h;
      env.sunDir.set(env.sunDir.x * k, 0.035, env.sunDir.z * k);
    }
    env.daylight = M.daylight * (1 - 0.38 * mix.overcast - 0.12 * mix.storm);
    // (round 45) the sun's own day factor, before cloud dims it: the night
    // looks of the land (walls darkening, lights coming on) follow the sun's
    // dusk, so a storm does not bring them on half an hour early
    env.sunDay = M.daylight;
    // (round 39) Street lamps, square lamps and lit windows (env.lamps, 0 by
    // day .. 1 lit) follow the light the land actually gets: the sun's
    // direct light by its height, plus the sky's, through the exposure, as
    // the age and the weather leave them. They followed the daylight left in
    // the sky, which stays high until the sun is down: in an age of long,
    // dim nights a town at 17:30 was near black with every lamp off (light
    // about 0.38 here, against 0.73 for a golden summer 17:30 and 3.2 at
    // noon). Lamps start at about 0.7 and are all lit by 0.4.
    {
      const lum = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
      // (round 45: by the height the key light falls from, a storm's lifted
      // light included: SkyModel.keyElev, the sun's own height otherwise)
      const key = M.keyIsMoon ? 0 : lum(M.keyColor) * M.keyIntensity * (M.keyElev ?? Math.max(0, M.sunDir.y));
      // (round 43: without the night's fill floor and a storm's daytime lift,
      // SkyModel.lampK, so the lamps come on as before)
      env.light = ((key + lum(M.hemiSky) * M.hemiIntensity) * M.exposure) / (M.lampK || 1);
      env.lamps = 1 - smoothstep(0.4, 0.7, env.light);
      // (round 45) a storm by day keeps its lamps at the noon storm's level
      // (about 0.7) at every daylight hour, keyed to the day factor: at 15:00
      // and 17:00 they and the lit windows were full on and read as night;
      // they come up to full as the sun goes
      env.lamps = Math.min(env.lamps, 1 - 0.3 * mix.storm * M.daylight);
      // (round 41) How many of the windows the night lights may light now
      // (1 = all of them): in a storm or under heavy cloud by day the
      // lamps come on, but only about a quarter of the windows, as the sun
      // still lights the rooms behind the rest (a noon storm lit nearly
      // every window and read as a rainy night). The share returns to the
      // night's as the sun's own daylight goes, so a clear dusk, the
      // Twilight age's included, lights them all.
      const wx = Math.min(1, Math.max(mix.storm, mix.overcast * 0.85, mix.fog * 0.6));
      env.winShare = 1 - wx * smoothstep(0.35, 0.85, M.daylight);
    }
    env.night = M.night;
    env.golden = M.golden;
    env.sunColor.copy(M.sunLightColor).multiplyScalar(M.keyIsMoon ? 0 : Math.min(1.1, M.keyIntensity / 3.3));
    env.sunIntensity = M.keyIsMoon ? 0 : M.keyIntensity;
    env.moonDir.copy(M.moonDir);
    env.lightDir.copy(M.keyDir);
    env.lightColor.copy(M.keyColor).multiplyScalar(M.keyIntensity);
    env.skyColor.copy(M.zenith);
    env.horizonColor.copy(M.horizon);
    // (round 35) what the water mirrors and scatters: the sky with a third of
    // the age's tint (a warm age's brown sky turned cold seas near-black), and
    // the tint the age lays on the key light, which ice and snow take out
    (env.waterSky || (env.waterSky = new THREE.Color())).copy(M.zenithN).lerp(M.zenith, 0.33);
    (env.waterHorizon || (env.waterHorizon = new THREE.Color())).copy(M.horizonN).lerp(M.horizon, 0.33);
    (env.ageKey || (env.ageKey = new THREE.Color())).copy(M.ageKey);
    env.fogColor.copy(M.horizon).lerp(M.groundHaze, 0.3);
    // safe fallback for anything that samples the background colour
    if (game.scene.background?.isColor) game.scene.background.copy(env.fogColor);
    env.ambientColor.copy(M.hemiSky).multiplyScalar(M.hemiIntensity);
    env.wetness = W.wetness;
    env.snowCover = W.snowCover;
    env.mist = mix.fog;
    env.cloudCover = mix.cover;
    env.overcast = mix.overcast;
    W.report(env.weather);

    this.updatePost(dt, flash);
  }

  // Offscreen work right before the frame is drawn.
  preRender(renderer, dt) {
    // shadow resolution by tier, power saver and zoom (with hysteresis)
    let want = this.game.pipeline?.tier?.shadowMap || 2048;
    const z = this.game.view?.zoom01 ?? 0.5;
    this._shadowFar = z > (this._shadowFar ? 0.56 : 0.64);
    if (this.game.settings?.powerSaver) want = Math.min(want, 1024);
    else if (this._shadowFar) want = Math.max(1024, want / 2);
    const sh = this.key.shadow;
    if (sh.mapSize.x !== want) {
      sh.mapSize.set(want, want);
      sh.map?.dispose();
      sh.map = null;
    }
    this.clouds.renderShadow(renderer);
    this.sky.updateEnvironment(renderer, this.game.scene, dt);
    this.shadowBudget(renderer);
    // Warm every program once (hidden weather / lightning meshes included)
    // after the first environment capture, so the first storm doesn't hitch.
    if (!this._warmed && this.game.frame >= 3 && this.game.scene.environment) {
      this._warmed = true;
      try {
        this.compileScene(renderer);
      } catch (err) {
        console.warn('[atmosphere] program warm-up skipped', err);
      }
    }
    // Also warm the power-saver (or full-quality) variants: renderers switch
    // lights and materials when the saver toggles, which otherwise compiles
    // a few dozen programs at the moment the player flips it.
    if (this._warmed && !this._warmedPS && this.game.frame >= 6) {
      this._warmedPS = true;
      const g = this.game;
      const s = g.settings;
      const was = !!s.powerSaver;
      const step = () => {
        for (const sys of g.visualSystems || []) {
          if (sys === this) continue;
          try {
            sys.update?.(0);
          } catch (e) {
            /* best effort */
          }
        }
      };
      try {
        s.powerSaver = !was;
        step();
        this.compileScene(renderer);
      } catch (err) {
        console.warn('[atmosphere] power-saver warm-up skipped', err);
      } finally {
        s.powerSaver = was;
        step();
      }
    }
  }

  // Compile every material for the main pass. The scene is drawn into the
  // composer's HDR buffer (linear output), so compile with that target bound:
  // compiling for the canvas would build sRGB-output variants nobody uses.
  compileScene(renderer) {
    const prev = renderer.getRenderTarget();
    const rt = this.game.pipeline?.composer?.inputBuffer || null;
    renderer.setRenderTarget(rt);
    const c = this.clouds;
    const hidden = [c?.sheet, c?.cirrus, c?.scud].filter((m) => m && !m.visible);
    for (const m of hidden) m.visible = true;
    try {
      renderer.compile(this.game.scene, this.game.cameraRig.camera);
    } finally {
      for (const m of hidden) m.visible = false;
      renderer.setRenderTarget(prev);
    }
  }

  // Shadow map budget: static casters are re-rendered only when the fitted
  // light frustum moves, the world changes (rate limited) or on a slow
  // heartbeat; units are composited into the cached map every frame
  // (see ShadowCache).
  shadowBudget(renderer) {
    // compare what fitShadow() set this frame (the shadow camera itself only
    // moves when the map is re-rendered)
    const L = this.key;
    const c = L.shadow.camera;
    const sig = this._shadowSig || (this._shadowSig = new Float32Array(10));
    const lp = L.position,
      tp = L.target.position;
    // Compare against the state of the last re-render. The light direction
    // (1.2 degree steps), window size (6% steps) and depth range (whole
    // units) are already quantised in fitShadow and must match exactly: the
    // cached map and the units composited into it share the shadow camera.
    // Only the window's slide while the camera pans gets a tolerance (1.5% of
    // its width, well inside the fitted margin), so panning no longer
    // re-renders every static caster each frame.
    const dx = lp.x - tp.x,
      dy = lp.y - tp.y,
      dz = lp.z - tp.z;
    const w = c.right - c.left,
      h = c.top - c.bottom;
    const now = [dx, dy, dz, tp.x, tp.y, tp.z, w, h, c.near, c.far];
    let changed = !this._shadowInit;
    if (!changed) {
      for (const i of [0, 1, 2, 6, 7, 8, 9]) if (Math.abs(now[i] - sig[i]) > 1e-3) changed = true;
      const span = Math.max(1e-3, Math.abs(w), Math.abs(h));
      if (!changed && Math.hypot(now[3] - sig[3], now[4] - sig[4], now[5] - sig[5]) > 0.015 * span) changed = true;
    }
    if (changed) for (let i = 0; i < 10; i++) sig[i] = now[i];
    this._shadowInit = true;
    // zoomed far out the shadow window may trail the camera by two frames:
    // re-render at most every third frame while moving
    if (changed) this._shadowPending = true;
    if (this._shadowPending && ((this.game.view?.zoom01 ?? 0) > 0.62 || this.game.settings?.powerSaver)) {
      this._shadowSkip = (this._shadowSkip || 0) + 1;
      changed = this._shadowSkip >= 3;
    } else changed = !!this._shadowPending;
    if (changed) {
      this._shadowPending = false;
      this._shadowSkip = 0;
    }
    if (this.shadowCache && !this.shadowCache.disabled) this.shadowCache.begin(renderer, changed);
    else {
      renderer.shadowMap.autoUpdate = true;
      this.key.shadow.autoUpdate = true;
    }
  }

  // ---- shadows --------------------------------------------------------------
  // Fit the key light's orthographic shadow frustum to the camera's ground
  // footprint, in light space, snapped to whole shadow texels so the shadow
  // map never shimmers while panning; extents are quantised so it doesn't
  // breathe over hills either.
  fitShadow(camera, lightDir) {
    const world = this.game.world;
    if (this._maxHDirty) {
      let m = 0;
      const h = world.height;
      for (let i = 0; i < h.length; i++) if (h[i] > m) m = h[i];
      this._maxH = m;
      this._maxHDirty = false;
    }
    const yLow = -1.5;
    const yHigh = Math.min(Math.max(2, this._maxH) + 3, 16);
    const rig = this.game.cameraRig;
    const camPos = camera.position;
    const maxT = rig.cur.dist * 3 + 60;
    const pts = this._pts;
    let n = 0;
    const ndc = [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ];
    camera.updateMatrixWorld();
    for (const [x, y] of ndc) {
      const d = this._v.set(x, y, 0.5).unproject(camera).sub(camPos).normalize();
      for (const plane of [yLow, yHigh]) {
        let t = d.y < -1e-4 ? (plane - camPos.y) / d.y : maxT;
        if (t < 0 || t > maxT) t = maxT;
        pts[n++].copy(camPos).addScaledVector(d, t);
      }
    }
    pts[n++].copy(rig.target);

    const sd = this._shadowDir || (this._shadowDir = lightDir.clone().normalize());
    if (sd.angleTo(lightDir) > 0.021) sd.copy(lightDir).normalize(); // ~1.2 deg steps
    const lz = this._lz.copy(sd);
    const lx = this._lx;
    if (Math.abs(lz.y) > 0.999) lx.set(1, 0, 0);
    else lx.crossVectors(UP, lz).normalize();
    const ly = this._ly.crossVectors(lz, lx);
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity,
      sumZ = 0;
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const px = p.dot(lx),
        py = p.dot(ly);
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
      sumZ += p.dot(lz);
    }
    const margin = 2 + rig.cur.dist * 0.02;
    const q = (v) => Math.pow(1.06, Math.ceil(Math.log(Math.max(v, 4)) / Math.log(1.06)));
    const w = q(maxX - minX + margin * 2);
    const h = q(maxY - minY + margin * 2);
    const size = this.key.shadow.mapSize.x;
    const tx = w / size,
      ty = h / size;
    const cx = Math.round((minX + maxX) / 2 / tx) * tx;
    const cy = Math.round((minY + maxY) / 2 / ty) * ty;
    const cz = Math.round(sumZ / n); // quantised: stable map while idle
    const D = 300;
    const L = this.key;
    L.target.position.set(0, 0, 0).addScaledVector(lx, cx).addScaledVector(ly, cy).addScaledVector(lz, cz);
    L.position.copy(L.target.position).addScaledVector(lz, D);
    L.target.updateMatrixWorld();
    L.updateMatrixWorld();
    let near = Infinity,
      far = -Infinity;
    for (let i = 0; i < n; i++) {
      const dd = D + cz - pts[i].dot(lz);
      if (dd < near) near = dd;
      if (dd > far) far = dd;
    }
    const lift = (yHigh - yLow) / Math.max(0.12, lz.y) + 8;
    near = Math.max(0.5, Math.floor(near - lift));
    far = Math.ceil(far + 10);
    const c = L.shadow.camera;
    c.left = -w / 2;
    c.right = w / 2;
    c.bottom = -h / 2;
    c.top = h / 2;
    c.near = near;
    c.far = far;
    c.updateProjectionMatrix();
    const texel = Math.max(tx, ty);
    L.shadow.normalBias = texel * 1.3 + 0.01;
    L.shadow.bias = -(texel * 0.5 + 0.015) / (far - near);
  }

  // ---- post parameters --------------------------------------------------------
  updatePost(dt, flash) {
    const game = this.game;
    const M = this.model;
    const W = this.weather.mix;
    const P = this.post;
    const rig = game.cameraRig;
    const dist = rig.cur.dist;

    P.exposure = M.exposure * (1 + 0.04 * flash);
    P.shadowTint.copy(M.shadowTint);
    P.highTint.copy(M.highTint);
    P.grade.set(M.saturation, M.vibrance, M.contrast, 0.45);
    P.midTint.copy(M.midTint);
    P.ageMid.copy(M.ageMid);
    P.ageShd.copy(M.ageShd);
    // night sea floor: moonlight on water, never pure black (dark ages too)
    {
      const nk = M.night;
      const moon = M.keyIsMoon ? M.keyIntensity : 0.25 * nk;
      P.moonSea.copy(M.keyIsMoon ? M.keyColor : M.hemiSky).multiplyScalar(0.008 + 0.022 * moon).add(this._c2 || (this._c2 = new THREE.Color()).copy(M.zenith).multiplyScalar(0.10)).multiplyScalar(nk); // (dim: rivers and sea glowed pale blue at night)
    }
    // wet sheen on rain-soaked surfaces
    P.wet = Math.min(1, this.weather.wetness * 1.1) * (0.4 + 0.6 * W.rain);
    P.lightDir.copy(M.keyDir);
    P.lightColor.copy(M.keyColor).multiplyScalar(M.keyIntensity);
    P.flash.set(0.5, 0.58, 0.8).multiplyScalar(flash * 0.04);
    P.vignette.set(0.3 + 0.1 * M.night + 0.1 * W.storm + (M.ageVig || 0), 0.42, 1.02, 0);
    P.vignetteColor.setRGB(0.27, 0.24, 0.3).lerp(this._c1 || (this._c1 = new THREE.Color(0.1, 0.14, 0.3)), M.night * 0.6);
    if (M.ageVig > 0.001 && M.ageVigC) P.vignetteColor.lerp(M.ageVigC, Math.min(1, M.ageVig * 4));
    // (round 33) the map zoom by day: a neutral, a little more saturated grade
    // (no warm split toning, a lighter grey vignette), so the noon map reads
    // as clear daylight rather than sepia. Close and mid zoom are unchanged.
    {
      const mz = smoothstep(100, 200, dist) * (1 - M.night);
      if (mz > 0.001) {
        P.highTint.multiplyScalar(1 - 0.85 * mz);
        P.midTint.multiplyScalar(1 - 0.85 * mz);
        P.shadowTint.multiplyScalar(1 - 0.5 * mz);
        P.grade.x *= 1 + 0.12 * mz;
        P.grade.y += 0.08 * mz;
        P.vignette.x *= 1 - 0.5 * mz;
        P.vignetteColor.lerp(this._c3 || (this._c3 = new THREE.Color(0.3, 0.31, 0.34)), 0.7 * mz);
      }
    }

    // haze starts around the focus distance; thicker in rain / fog
    const hazeDensity = Math.max(0.0008, 0.0026 + 0.001 * W.overcast + 0.012 * W.fog + 0.0008 * W.rain + 0.0012 * W.snow + (M.ageHazeD || 0));
    P.haze.set(dist * 0.9 + 8, hazeDensity / Math.max(1, game.view?.worldScale || 1), 0.022, 1);
    // ground mist: dawn wisps, thick in fog weather, a little in snow / rain
    const mistAmt = Math.max(W.fog, this.weather.morningMist);
    const mistDensity = 0.004 + 0.05 * mistAmt * mistAmt + 0.002 * W.rain + 0.006 * W.snow;
    const mistH = 1.5 + 4.5 * W.fog;
    P.mist.set(mistDensity, 1 / mistH, 0.2, 0.55 + 0.4 * W.fog);
    P.mistColor.copy(M.mistColor);
    const cs = game.env.cloudShadow;
    if (cs) {
      P.cloudTex = cs.texture;
    }
    P.heightTex = game.terrain?.heightTexture || null;
    P.worldW = game.world.w;
    P.worldH = game.world.h;
    P.worldWrap = geoWrapOn(game.world); // (the round world's sides are no edge)
    // regional World Map windows: a sea mist over the border so land running
    // off the window fades out (strongest at the overview, where the box shows)
    {
      const geo = game.world.meta?.geo;
      const reg = geo && geo.region && geo.region !== 'world' && !geo.wrap;
      const span = Math.max(game.world.w, game.world.h);
      // (the band widens with the view: ~10 tiles up close, ~30 at the
      // overview; the land itself ends in a ragged coast inside it, so a
      // wider veil only drew a fogged frame over that coast)
      P.edgeFog.set(reg ? 1 : 0, Math.max(10, Math.min(span * 0.034, dist * 0.034)), 0.5 + 0.35 * smoothstep(60, Math.max(160, span * 0.7), dist), 0.6);
    }
    P.fogColor.copy(M.horizon).lerp(M.groundHaze, 0.4);

    // high threshold by day (only true highlights glow), lower at night for lamps
    P.bloom.threshold = (2.1 - 0.9 * M.night) / Math.max(0.5, M.exposure);
    P.bloom.smoothing = 0.4;
    P.bloom.intensity = 0.42 + 0.25 * M.night + 0.3 * flash;

    // depth of field: focus on the ground at the screen centre
    let focus = dist;
    const cam = rig.camera;
    this._ray.origin.copy(cam.position);
    cam.getWorldDirection(this._ray.direction);
    // (round 31) following a creature or craft, the focus locks to it (at
    // distance 2.5 the centre ray ran on past the person to the ground
    // behind, and the followed person was out of focus)
    const fol = rig._followed?.();
    if (fol) {
      const fy = fol.y ?? game.world.surfaceAt(fol.x, fol.z);
      const bh = game.picker?.bodyHeight ? game.picker.bodyHeight(fol) : 0.18;
      focus = cam.position.distanceTo(this._v.set(fol.x, fy + bh * 0.5, fol.z));
      this._focus = focus;
    } else if (dist < 40) {
      // (round 33) with nothing followed, close in the focus is the ground
      // under the camera's target, the point the view turns round (at 4
      // tiles the centre ray met ground the focus then eased toward a frame
      // at a time, from wherever the camera had been: under a slow frame
      // rate the whole frame was out of focus for seconds); a jump of the
      // view is taken at once
      const T = rig.target;
      const gy = Math.max(0, game.world.heightAt(T.x, T.z));
      focus = cam.position.distanceTo(this._v.set(T.x, gy, T.z));
      const f0 = this._focus;
      this._focus = !f0 || f0 > focus * 1.5 || f0 < focus / 1.5 ? focus : approach(f0, focus, 10, dt || 1);
    } else {
      const hit = game.picker?.intersect?.(this._ray, true);
      if (hit) focus = cam.position.distanceTo(this._v.set(hit.x, hit.y, hit.z));
      this._focus = this._focus ? approach(this._focus, focus, 10, dt || 1) : focus;
    }
    // strong only close up; a gentle miniature hint at mid zoom; off far out
    const s = (1 - 0.72 * smoothstep(25, 90, dist)) * (1 - smoothstep(90, 140, dist));
    // (round 33) below about 6 tiles the in-focus band widens (from +-20% of
    // the focus distance to about +-40% at 4 tiles) and the blur softens, so
    // the ground round the target and the street in front stay sharp
    const wide = 1 - smoothstep(3.5, 7, dist);
    P.dof.focus = this._focus;
    P.dof.band = 0.2 + 0.03 * (1 - s) + 0.24 * wide;
    // (round 35) following a creature or craft, the sharp band is about 0.6
    // times the focus distance deep (+-30%) out to 10 tiles, easing back by
    // 20: at a 7-tile follow only the person and a sliver round them were
    // sharp, and the street they walked was a blur a step away
    if (fol) P.dof.band = Math.max(P.dof.band, 0.3 - 0.1 * smoothstep(10, 20, dist));
    P.dof.ramp = 0.42 + 0.2 * wide;
    P.dof.maxCoc = 4.5 * s * (1 - 0.3 * wide);
    P.dof.nearBoost = 0.8;

    // AO scale follows the zoom: fine contact shadows close, valleys far
    P.ao.radius = THREE.MathUtils.clamp(0.9 + dist * 0.022, 1.0, 6.5);
    P.ao.intensity = 1.5;
    P.ao.falloff = 1.0;
  }
}
