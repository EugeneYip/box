import * as THREE from 'three';
import { geoWrapOn } from '../world/geo.js';
import { SEA_LEVEL } from '../world/constants.js';
import { BUILDING_TYPES } from '../sim/civ/catalog.js';
import { BUILDING } from './scale.js';

// The close-zoom cutaway (round 25, reworked rounds 27, 29 and 37): within
// about 14.5 tiles (half of uCut, below) a building whose box stands on the
// line from the eye to the target, or close in front of the eye, fades out
// whole, so a roof never hides the followed person. The camera works out on
// the CPU which buildings to cut (never the one that holds the target):
//   on       building id -> its own strength 0..1 (eased, so it fades in and
//            out), every cut building, read by the BuildingRenderer, which
//            writes it into each of that building's instances (its models,
//            footing and site pieces) and outlines its plot on the ground
//   uCut     overall strength 0..1 (1 under distance 12, none past 17)
// and, for the things drawn with materials of their own (banners, staffs,
// sails, fences: material.js withCutaway), the strongest CUT_N plots:
//   uCutBox  footprints (minX, minZ, maxX, maxZ) in world units
//   uCutA    each footprint's own strength 0..1
//   uCamW    the camera's world matrix (view space -> world space)
export const CUT_N = 12;
export const CAM_CUT = {
  on: new Map(),
  uCut: { value: 0 },
  uCutD: { value: 10 },
  uCutTan: { value: 0.34 },
  uCutBox: { value: Array.from({ length: CUT_N }, () => new THREE.Vector4(0, 0, -1, -1)) },
  uCutA: { value: new Array(CUT_N).fill(0) },
  uCamW: { value: new THREE.Matrix4() },
  // (round 31) the point the camera looks at, in world units: trees between
  // the eye and it fade out (src/render/nature/floraMaterial.js), as
  // buildings are cut
  uCutT: { value: new THREE.Vector3() },
};
// cut range: full at CUT_NEAR, gone by CUT_FAR (round 35: from 10 and 14; a
// big building on the sight line at 12 tiles was only half cut)
const CUT_NEAR = 12,
  CUT_FAR = 17;
// (round 35) the tall modern buildings, for the cut's height estimate
const TALL = new Set(['skyscraper', 'arcology', 'vertfarm', 'climatetower', 'controlspire', 'radiomast', 'skyshield']);

// (round 35) The close camera's lift over rough ground keeps a slanting
// view: it adds at most LIFT_MAX to the zoom's own pitch and never takes the
// pitch past PITCH_MAX (round 33's lifts ran to 78-80 deg, near straight
// down, on any rugged ground). Where that is not enough the view turns away
// from the high side (CameraRig._swing) rather than looking down.
const DEG = Math.PI / 180;
const LIFT_MAX = 20 * DEG,
  PITCH_MAX = 62 * DEG;
// Ground beyond the target counts as a wall only where it stands WALL_RISE
// above the target and rises at least WALL_SLOPE per unit there (round 33
// counted anything 0.2 above, so a gentle rise behind a town was a cliff).
const WALL_RISE = 1.2,
  WALL_SLOPE = 0.35;
// (round 39) Close in, terrain nearer than COVER_K of the way to the target
// may cover no more than COVER_MAX of the lower frame or of the whole frame;
// the lift may then take the pitch up to PITCH_MAX (past LIFT_MAX), the view
// turns, and failing both the eye slides in toward the target (DOLLY_MIN of
// the way at most) or, where that does not help, backs out (DOLLY_MAX)
// (round 41) A ray now counts as covered where the depth of field blurs
// what it meets as near ground: nearer than COVER_K of the way to the plane
// at the target's height and at a view depth under COVER_Z of the target's
// distance (MiniatureDOF blurs from about 0.83 of the focus distance in);
// round 39's 0.8 of the way missed a mountainside beside the target that
// the blur turned into a third of the frame. The test runs under COVER_D
// and, when a pitch was asked for, under COVER_DP (it ran under 16 only).
// (round 43) COVER_D 50, from 30: after the player turned a followed car's
// view at the 35 tiles they had wheeled out to, a blurred hillside filled a
// third of the frame; past 30 tiles the eye slides in by no more than
// DOLLY_MID, so the lift does most of the clearing there.
const COVER_K = 0.93,
  COVER_Z = 0.85,
  COVER_MAX = 0.2,
  COVER_D = 50,
  COVER_DP = 60,
  DOLLY_MIN = 0.5,
  DOLLY_MID = 0.75,
  DOLLY_MAX = 1.45,
  STEEP_MAX = 0.5;
// yaw turns tried past the cap, nearest first
const SWING = [35, -35, 70, -70, 105, -105, 140, -140, 180].map((d) => d * DEG);
// (round 41) The close camera's own moves are calm. What the terrain asks
// for (a lift, a slide in, a turn) is worked out at most every NEED_DT; a
// lift or a slide starts only once that need has stood for HOLD_T, and then
// eases in over half a second or more (at most LIFT_RATE); it settles back
// only once the need has been gone for SETTLE_T. A car driving past a
// hillside jerked the pitch from 38 to 53-62 degrees and back within two
// seconds. A followed unit's first FOLLOW_CALM seconds never turn the view
// (the eye slides in instead), and after that a follow turns only when
// sliding in cannot clear the view and the trouble has lasted HOLD_T.
// (round 43) A long frame (over LONG_DT, a slow phone, a tab coming back)
// counts as no more than FRAME_MAX in the calm rules: a need must stand for
// at least three frames, a lift or a slide moves a few degrees a frame, and,
// while following, a long frame catches up the position only and never
// turns the view. A turn the follow does make eases round at no more than
// YAW_RATE. Following a walker at 2.5 tiles at 0.45 s a frame, the view
// turned 30 -> 170 degrees between two frames and the pitch pumped between
// 34 and 61 degrees, 18 degrees a frame.
const NEED_DT = 0.1,
  HOLD_T = 0.3,
  SETTLE_T = 0.8,
  LIFT_RATE = 40 * DEG,
  FOLLOW_CALM = 4,
  LONG_DT = 0.12,
  FRAME_MAX = 0.1,
  YAW_RATE = 50 * DEG;

// Smooth god-view camera: orbits a ground target. Zooming out tilts the view
// toward top-down; zooming in lowers it for a diorama perspective.
//   target (x,z) on the ground, distance, yaw (radians), pitch (radians).
export class CameraRig {
  constructor(game) {
    this.game = game;
    const world = game.world;
    this.camera = new THREE.PerspectiveCamera(38, innerWidth / innerHeight, 0.5, 2000);
    // round 24: people and vehicles are half size, so the camera may come a
    // little closer (a person stays readable at the closest zoom)
    this.minDist = 5;
    // (round 27) following a creature or car, or with one selected, the camera
    // may come closer still, so a half-size person stands about 60 px tall;
    // zooming out or letting go returns to minDist smoothly
    this.closeMin = 2.5;
    // the screen area the HUD leaves visible, in CSS px (the UI keeps it up
    // to date): a followed unit is framed at its middle, not behind the tray
    this.viewRect = null;
    this._vOff = { x: 0, y: 0 };
    // building id -> eased cut strength (shared with the renderer: CAM_CUT.on)
    this._cutA = CAM_CUT.on;
    this._dt = 1 / 60;
    // a wide (2:1) map is framed by its width on a landscape screen; squares
    // are unchanged (the height wins). This is the reference distance: the
    // pitch tops out here, and the renderers' zoom level reads 1 from here on.
    this.maxDist = Math.max(world.w * 0.8, world.h) * 1.15;
    // the zoom-out limit: never less than maxDist, and far enough that the
    // whole map fits on this screen whatever its aspect (a portrait regional
    // map on a wide screen, a 2:1 map on a phone held upright)
    this.limitDist = this.maxDist;
    this._land = null;
    this._landT = 0;
    game.events?.on?.('world:regenerated', () => (this._land = null));
    this.target = new THREE.Vector3(world.w / 2, 0, world.h / 2);
    this.goal = { x: world.w / 2, z: world.h / 2, dist: this.maxDist * 0.55, yaw: 0, pitchBias: 0 };
    this.cur = { ...this.goal };
    this.autoPitch = true;
    this.manualPitch = null; // radians when not auto
    this.shake = 0;
    this._shakeT = 0;
    this.keys = new Set();
    this.follow = null; // optional object with .x/.z to follow (e.g. a unit)
    this.fitLimit();
  }

  // Is the closer follow zoom allowed now? (a followed or selected creature or car)
  closeOK() {
    const f = this.follow;
    if (f && f.alive !== false && f.x != null) return true;
    const s = this.game.selected;
    return !!(s && (s.kind === 'unit' || s.kind === 'vessel') && s.ref && s.ref.alive !== false);
  }
  // The nearest the camera may come.
  zoomMin() {
    return this.closeOK() ? this.closeMin : this.minDist;
  }
  // The farthest the camera may pull back.
  zoomMax() {
    return Math.max(this.maxDist, this.limitDist);
  }

  // The distance at which the whole map fits on screen at the top pitch, north up,
  // with a small margin.
  fitLimit() {
    const W = this.game.world;
    const cam = new THREE.PerspectiveCamera(this.camera.fov, this.camera.aspect || innerWidth / innerHeight, 1, 1e6);
    const pitch = THREE.MathUtils.degToRad(70);
    const v = new THREE.Vector3();
    const cx = W.w / 2,
      cz = W.h / 2;
    const corners = [
      [0, 0],
      [W.w, 0],
      [0, W.h],
      [W.w, W.h],
    ];
    const fits = (d, yaw) => {
      const horiz = Math.cos(pitch) * d;
      cam.position.set(cx + Math.sin(yaw) * horiz, Math.sin(pitch) * d, cz + Math.cos(yaw) * horiz);
      cam.lookAt(cx, 0, cz);
      cam.updateMatrixWorld();
      for (const [x, z] of corners) {
        v.set(x, 0, z).project(cam);
        if (v.z > 1 || Math.abs(v.x) > 0.97 || Math.abs(v.y) > 0.97) return false;
      }
      return true;
    };
    let lo = this.minDist,
      hi = Math.max(W.w, W.h) * 20;
    for (let i = 0; i < 30; i++) {
      const m = (lo + hi) / 2;
      if (fits(m, 0)) hi = m;
      else lo = m;
    }
    const need = Math.max(this.maxDist, hi);
    this.limitDist = need;
    if (this.goal) this.goal.dist = Math.min(this.goal.dist, this.zoomMax());
    return need;
  }

  // The land (above sea level) sampled on a coarse grid, cached; it is measured
  // again after a new world and every few seconds (terraforming moves it).
  landPoints() {
    if (this._land) return this._land;
    const W = this.game.world;
    const nx = 96,
      nz = Math.max(8, Math.round((nx * W.h) / W.w));
    const sx = W.w / nx,
      sz = W.h / nz;
    const pts = [];
    for (let j = 0; j < nz; j++)
      for (let i = 0; i < nx; i++) {
        const x = (i + 0.5) * sx,
          z = (j + 0.5) * sz;
        let h = 0;
        try {
          h = W.heightAt(x, z);
        } catch (e) {
          h = 0;
        }
        if (h > SEA_LEVEL + 0.05) pts.push(x, z);
      }
    this._land = Float32Array.from(pts);
    return this._land;
  }

  pitchFor(dist) {
    if (this.manualPitch != null) return this.manualPitch;
    const t = THREE.MathUtils.clamp((dist - this.minDist) / (this.maxDist - this.minDist), 0, 1);
    // 34deg when close, ~70deg when far
    return THREE.MathUtils.degToRad(34 + Math.pow(t, 0.6) * 36) + this.cur.pitchBias;
  }

  set(x, z, dist, yawDeg = 0, pitchDeg = null, instant = true) {
    this.goal.x = x;
    this.goal.z = z;
    this.goal.dist = THREE.MathUtils.clamp(dist, this.zoomMin(), this.zoomMax());
    this.goal.yaw = THREE.MathUtils.degToRad(yawDeg);
    this.manualPitch = pitchDeg == null || isNaN(pitchDeg) ? null : THREE.MathUtils.degToRad(pitchDeg);
    // (a new view: the yaw asked for is not a turn by the player, so the
    // view may still turn off a cliff there)
    this._yawSeen = this.goal.yaw;
    this._yawHold = null;
    this._swingT = 0;
    if (instant) {
      Object.assign(this.cur, this.goal);
      this._groundY = null; // no easing from the old spot's ground
      this._lift = null; // nor from its line-of-sight pitch
      this._dolly = null; // nor from its slide in off a hillside
      this._kc = this._kRoom = null;
      this._need = null; // (worked out afresh for the new spot)
      this._cutA.clear();
      this._dt = 1; // (settle everything eased at once)
    }
    this.apply();
    this._dt = 1 / 60;
  }

  // Pan by screen-space delta in pixels.
  panPixels(dx, dy) {
    const k = (this.cur.dist * 1.2) / innerHeight;
    const s = Math.sin(this.goal.yaw),
      c = Math.cos(this.goal.yaw);
    const px = this.goal.x,
      pz = this.goal.z;
    this.goal.x -= (dx * c + dy * s) * k;
    this.goal.z -= (-dx * s + dy * c) * k;
    this.follow = null;
    this.clampGoal(px, pz);
  }
  // Pan by world-space delta (used when dragging the ground precisely).
  panWorld(dx, dz) {
    const px = this.goal.x,
      pz = this.goal.z;
    this.goal.x += dx;
    this.goal.z += dz;
    this.follow = null;
    this.clampGoal(px, pz);
  }
  rotate(dyaw) {
    this.goal.yaw += dyaw;
  }
  // Zoom with wheel, keeping the point under the cursor fixed when given.
  zoom(factor, anchor = null) {
    const before = this.goal.dist;
    this.goal.dist = THREE.MathUtils.clamp(this.goal.dist * factor, this.zoomMin(), this.zoomMax());
    if (anchor) {
      const px = this.goal.x,
        pz = this.goal.z;
      const k = 1 - this.goal.dist / before;
      this.goal.x += (anchor.x - this.goal.x) * k;
      this.goal.z += (anchor.z - this.goal.z) * k;
      this.clampGoal(px, pz);
    }
  }
  // Keep land in view: a pan or zoom may not carry the view off into empty sea
  // or past the map's corner. "In view" means some land lies within the middle
  // 80% of the screen (measured on the ground at the target, both ways). A move
  // that loses the land slides along the coast on one axis if it can, else it
  // stops; a view that has already lost the land (zoomed in over open sea, a
  // followed ship) may still move, but only back toward land. Without a
  // previous position (a minimap jump) the goal is pulled to the nearest land.
  clampGoal(prevX = null, prevZ = null) {
    const w = this.game.world;
    const g = this.goal;
    // the view's half-size on the ground at the target, along the map's axes
    const fov = THREE.MathUtils.degToRad(this.camera.fov) / 2;
    const d = g.dist;
    const hx = d * Math.tan(fov) * (this.camera.aspect || 1);
    const hz = (d * Math.tan(fov)) / Math.max(0.3, Math.sin(this.pitchFor(d)));
    const sy = Math.abs(Math.sin(g.yaw)),
      cy = Math.abs(Math.cos(g.yaw));
    const ex = Math.max(1, cy * hx + sy * hz),
      ez = Math.max(1, sy * hx + cy * hz);
    const A = 0.8;
    // past the map's edge there is only empty sea: at most a tenth of the screen shows
    // beyond it (a view wider than the map stays centred on it)
    const edge = (v, prev, e, size) => {
      const m = Math.min(size / 2, A * e);
      let lo = m,
        hi = size - m;
      if (prev != null && Number.isFinite(prev)) {
        lo = Math.min(lo, prev);
        hi = Math.max(hi, prev);
      }
      return THREE.MathUtils.clamp(v, Math.max(0, lo), Math.min(size, hi));
    };
    // Round world (docs/ROUND-WORLD.md): past a side of the whole-Earth map the
    // camera pans on round to the other side (update() brings it back on)
    const wrap = geoWrapOn(w);
    if (wrap) g.x = THREE.MathUtils.clamp(g.x, -w.w * 0.25, w.w * 1.25);
    else g.x = edge(g.x, prevX, ex, w.w);
    g.z = edge(g.z, prevZ, ez, w.h);
    const pts = this.landPoints();
    if (!pts.length) return;
    // distance to the nearest land in half-screens (<= A: land is in view)
    const far = (x, z) => {
      let best = Infinity,
        bi = -1;
      for (let i = 0; i < pts.length; i += 2) {
        let dx = Math.abs(pts[i] - x);
        if (wrap) dx = Math.min(dx % w.w, w.w - (dx % w.w));
        const q = Math.max(dx / ex, Math.abs(pts[i + 1] - z) / ez);
        if (q < best) {
          best = q;
          bi = i;
        }
      }
      return { q: best, i: bi };
    };
    const now = far(g.x, g.z);
    if (now.q <= A) return;
    if (prevX == null || prevZ == null) {
      const lx = pts[now.i],
        lz = pts[now.i + 1];
      g.x = THREE.MathUtils.clamp(g.x, lx - A * ex, lx + A * ex);
      g.z = THREE.MathUtils.clamp(g.z, lz - A * ez, lz + A * ez);
      return;
    }
    const was = far(prevX, prevZ).q;
    if (now.q <= was) return;
    const ok = (x, z) => {
      const q = far(x, z).q;
      return q <= A || q <= was;
    };
    if (ok(g.x, prevZ)) g.z = prevZ;
    else if (ok(prevX, g.z)) g.x = prevX;
    else {
      g.x = prevX;
      g.z = prevZ;
    }
  }
  addShake(amount) {
    this.shake = Math.min(2.5, this.shake + amount);
  }

  update(dt) {
    // keyboard pan / rotate
    const speed = this.cur.dist * 0.9 * dt;
    let px = 0,
      pz = 0;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) pz -= 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) pz += 1;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) px -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) px += 1;
    if (px || pz) {
      const s = Math.sin(this.goal.yaw),
        c = Math.cos(this.goal.yaw);
      const ox = this.goal.x,
        oz = this.goal.z;
      this.goal.x += (px * c + pz * s) * speed;
      this.goal.z += (-px * s + pz * c) * speed;
      this.follow = null;
      this.clampGoal(ox, oz);
    }
    // the land outline drifts as the player raises and sinks it
    this._landT -= dt;
    if (this._landT <= 0) {
      this._landT = 8;
      this._land = null;
    }
    if (this.keys.has('KeyQ')) this.goal.yaw -= dt * 1.4;
    if (this.keys.has('KeyE')) this.goal.yaw += dt * 1.4;
    if (this.keys.has('Equal') || this.keys.has('NumpadAdd')) this.zoom(Math.pow(0.35, dt));
    if (this.keys.has('Minus') || this.keys.has('NumpadSubtract')) this.zoom(Math.pow(1 / 0.35, dt));

    // (round 33) a followed creature or craft that has left the world (a
    // vehicle at the end of its trip, a street car gone from the streets, a
    // death) is let go here and now, whether or not its card is open: the
    // view stays where it was last seen and eases back out to minDist, as
    // Escape does (a dead follow target lingered on the rig until the
    // inspector's next refresh, or for good when followed from Favorites)
    if (this.follow && this.follow.alive === false) {
      this.follow = null;
      this._fLast = null;
      if (this.goal.dist < this.minDist) this.goal.dist = this.minDist;
    }
    // the closer follow zoom ends when the unit is let go: back out to minDist
    if (this.goal.dist < this.minDist && !this.closeOK()) this.goal.dist = this.minDist;

    const wrapW = geoWrapOn(this.game.world) ? this.game.world.w : 0;
    if (this.follow && this.follow.alive !== false) {
      // (round 33) aim where the unit is drawn this frame (between its last
      // two ticks, as the renderers place it), and move the view with it by
      // the same step it took since the last frame: the eased chase alone
      // trailed a walking person by 8-19 px at the closest zoom (a constant
      // lag of its pace over the ease rate); the ease now only closes the
      // gap left when the follow starts
      const f = this.follow;
      const p = this._drawnAt(f);
      const L = this._fLast;
      if (L && L.ref === f) {
        let dx = p.x - L.x,
          dz = p.z - L.z;
        if (Math.abs(dx) + Math.abs(dz) < 2) {
          // (round 35) a craft moves the view by no more than it can drive
          // in the frame: a street car squaring up at the curb (or turning
          // into its lane) jumped up to 56 px at the closest zoom; the rest
          // of such a step is eased in below
          if (typeof f.speed === 'number' && (f.cls != null || f.def?.cls != null)) {
            const d = Math.hypot(dx, dz);
            const cap = Math.abs(f.speed) * dt * (this.game.paused ? 0 : this.game.speed || 1) * 1.5 + 0.004;
            if (d > cap) {
              dx *= cap / d;
              dz *= cap / d;
            }
          }
          this.cur.x += dx;
          this.cur.z += dz;
        }
      }
      this._fLast = { ref: f, x: p.x, z: p.z };
      this.goal.x = p.x;
      this.goal.z = p.z;
      // (a ship followed across the Round world's seam: the camera goes round with her)
      if (wrapW && Math.abs(this.goal.x - this.cur.x) > wrapW / 2) this.cur.x += this.goal.x > this.cur.x ? wrapW : -wrapW;
    } else this._fLast = null;

    const k = 1 - Math.exp(-dt * 9);
    const kz = 1 - Math.exp(-dt * 7);
    this.cur.x += (this.goal.x - this.cur.x) * k;
    this.cur.z += (this.goal.z - this.cur.z) * k;
    this.cur.dist += (this.goal.dist - this.cur.dist) * kz;
    // (round 43) a turn the follow made by itself eases round at YAW_RATE
    // (the player's own turns, or a turn of the goal from outside, as before)
    if (this._autoYaw != null && (this._autoYaw !== this.goal.yaw || !this._followed() || Math.abs(this.goal.yaw - this.cur.yaw) < 0.01)) this._autoYaw = null;
    if (this._autoYaw != null) {
      const m = YAW_RATE * Math.min(dt, FRAME_MAX);
      this.cur.yaw += Math.max(-m, Math.min(m, (this.goal.yaw - this.cur.yaw) * k));
    } else this.cur.yaw += (this.goal.yaw - this.cur.yaw) * k;
    if (wrapW && (this.cur.x < 0 || this.cur.x >= wrapW)) {
      const s = this.cur.x < 0 ? wrapW : -wrapW;
      this.cur.x += s;
      this.goal.x += s;
    }
    this.shake = Math.max(0, this.shake - dt * 2.2);
    this._shakeT += dt;
    this._dt = dt;
    this.apply();
  }

  // Does the line of sight from the eye at pitch p clear the terrain between
  // it and the target? It is sampled at a dozen points (round 25: on high
  // ground the closest zoom sat inside the hillside). v: {x, z, yaw, dist}.
  _sightClear(p, v, ty) {
    const W = this.game.world;
    const s = Math.sin(v.yaw),
      co = Math.cos(v.yaw);
    const horiz = Math.cos(p) * v.dist,
      up = Math.sin(p) * v.dist;
    for (let i = 1; i <= 12; i++) {
      const t = i / 12;
      const x = v.x + s * horiz * t,
        z = v.z + co * horiz * t;
      if (x < 0 || z < 0 || x > W.w - 1 || z > W.h - 1) continue;
      // (a margin that grows from nothing at the target toward the eye, so
      // flat ground never lifts the view: grass and low walls)
      if (Math.max(0, W.heightAt(x, z)) + (0.3 + 0.05 * v.dist) * t > ty + up * t) return false;
    }
    return true;
  }
  // The eye at pitch p looking at the target: its position and its forward,
  // right and up axes, for the frame tests below.
  _basis(p, v, ty) {
    const s = Math.sin(v.yaw),
      co = Math.cos(v.yaw);
    const sp = Math.sin(p),
      cp = Math.cos(p);
    const b = this._bas || (this._bas = {});
    b.ex = v.x + s * cp * v.dist;
    b.ey = ty + sp * v.dist;
    b.ez = v.z + co * cp * v.dist;
    b.fx = -s * cp;
    b.fy = -sp;
    b.fz = -co * cp;
    b.rx = co;
    b.rz = -s;
    b.ux = -s * sp;
    b.uy = cp;
    b.uz = -co * sp;
    b.tanH = Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2);
    b.asp = this.camera.aspect || 1;
    return b;
  }
  // (round 31) How much of the frame terrain near the eye covers at pitch p
  // (a blurred hillside filled the right half of the frame at 5 tiles).
  // (round 39) Rays through a 7 x 6 grid over the whole picture are marched
  // from the eye; a ray is covered where it meets the ground before COVER_K
  // of the way to the plane at the target's height, or of the way to the
  // target's distance when it never comes down to that plane (terrain that
  // near is out of focus, MiniatureDOF). Returns how far the covered shares
  // of the lower half and of the whole frame stand over COVER_MAX (0 when
  // within it). (Round 31 sampled the lower 60% only, 5 x 3 rays, at 70% of
  // the way, and let 30% pass: views were 40-70% blurred cliff.) The share
  // of rays meeting a cliff (slope over 1.2) within 1.3 times the target's
  // distance is left in _cfSteep, for _swing.
  _coverFrac(p, v, ty) {
    const W = this.game.world;
    const B = this._basis(p, v, ty);
    const wMax = W.w - 1,
      hMax = W.h - 1;
    const D = v.dist;
    let nL = 0,
      hL = 0,
      n = 0,
      hit = 0,
      steep = 0;
    for (let j = 0; j < 6; j++) {
      const b = -0.86 + j * 0.344; // NDC, bottom to top
      for (let i = 0; i < 7; i++) {
        const a = -0.86 + i * 0.287;
        let dx = B.fx + B.rx * a * B.tanH * B.asp + B.ux * b * B.tanH,
          dy = B.fy + B.uy * b * B.tanH,
          dz = B.fz + B.rz * a * B.tanH * B.asp + B.uz * b * B.tanH;
        const l = Math.hypot(dx, dy, dz);
        dx /= l;
        dy /= l;
        dz /= l;
        // how far along the ray its covered stretch reaches (round 41: the
        // near side of the depth of field's blur, see COVER_Z)
        const zf = dx * B.fx + dy * B.fy + dz * B.fz;
        const L = Math.min(COVER_K * (dy < -0.02 ? Math.min((B.ey - ty) / -dy, 1.3 * D) : 1.3 * D), (COVER_Z * D) / Math.max(0.3, zf));
        let c = 0,
          tp = 0,
          hp = B.ey - Math.max(0, W.heightAt(Math.min(wMax, Math.max(0, B.ex)), Math.min(hMax, Math.max(0, B.ez))));
        for (let k = 1; k <= 20; k++) {
          const t = (k / 20) * 1.3 * D;
          const x = B.ex + dx * t,
            z = B.ez + dz * t;
          if (x < 0 || z < 0 || x > wMax || z > hMax) continue;
          const h = B.ey + dy * t - (Math.max(0, W.heightAt(x, z)) + 0.05);
          if (h < 0) {
            // (where between the samples the ray met the ground)
            const tc = hp > 0 ? tp + ((t - tp) * hp) / (hp - h) : t;
            if (tc <= L) c = 1;
            // (and whether the ground it meets round the target is a cliff)
            const sx = W.heightAt(x + 0.5, z) - W.heightAt(x - 0.5, z),
              sz = W.heightAt(x, z + 0.5) - W.heightAt(x, z - 0.5);
            if (Math.hypot(sx, sz) > 1.2) steep++;
            break;
          }
          tp = t;
          hp = h;
        }
        n++;
        hit += c;
        if (b < 0) {
          nL++;
          hL += c;
        }
      }
    }
    this._cfSteep = steep / n;
    return Math.max(0, hL / nL - COVER_MAX) + Math.max(0, hit / n - COVER_MAX);
  }
  // (round 33) The share of the upper frame that a wall beyond the target
  // fills at pitch p. Rays through a 5 x 4 grid of points in the upper half
  // are marched out to 1.5 times the eye's distance to the target; a ray is
  // on a wall where it meets ground that stands well above the target and is
  // steep there (round 35: WALL_RISE, WALL_SLOPE; a gentle rise is only
  // landscape beyond the target and never pitched the view up).
  _wallFrac(p, v, ty) {
    const W = this.game.world;
    const B = this._basis(p, v, ty);
    const wMax = W.w - 1,
      hMax = W.h - 1;
    const D = v.dist;
    let n = 0,
      hit = 0;
    for (let j = 0; j < 4; j++) {
      const b = 0.15 + j * 0.25; // upper frame, NDC
      for (let i = 0; i < 5; i++) {
        const a = -0.8 + i * 0.4;
        let dx = B.fx + B.rx * a * B.tanH * B.asp + B.ux * b * B.tanH,
          dy = B.fy + B.uy * b * B.tanH,
          dz = B.fz + B.rz * a * B.tanH * B.asp + B.uz * b * B.tanH;
        const l = Math.hypot(dx, dy, dz);
        dx /= l;
        dy /= l;
        dz /= l;
        n++;
        for (let k = 1; k <= 16; k++) {
          const t = (k / 16) * 1.5 * D;
          const x = B.ex + dx * t,
            z = B.ez + dz * t;
          if (x < 0 || z < 0 || x > wMax || z > hMax) break;
          const g = Math.max(0, W.heightAt(x, z));
          if (g > B.ey + dy * t) {
            // (the ray may meet the foot of the face: its top is read a
            // unit or two on, along the ray)
            const hl = Math.hypot(dx, dz) || 1;
            const top = Math.max(g, W.heightAt(x + dx / hl, z + dz / hl), W.heightAt(x + (2 * dx) / hl, z + (2 * dz) / hl));
            if (top > ty + WALL_RISE) {
              const sx = W.heightAt(x + 0.5, z) - W.heightAt(x - 0.5, z),
                sz = W.heightAt(x, z + 0.5) - W.heightAt(x, z - 0.5);
              if (Math.hypot(sx, sz) > WALL_SLOPE) hit++;
            }
            break;
          }
        }
      }
    }
    return n ? hit / n : 0;
  }
  // The least extra pitch (radians, 0 up to the cap) at which the eye sees
  // the target over the terrain and, close in (`near`), terrain covers no
  // more than about 30% of the lower frame and a wall no more than about 30%
  // of the upper frame. ok is false when even the cap leaves one of these
  // unmet; bad then says by how much (1 for a hidden target, plus the
  // shares over the limits).
  _liftAt(pitch, v, ty, near) {
    // (round 39) close in, past LIFT_MAX up to PITCH_MAX when terrain
    // covers the frame
    const cap = Math.max(0, Math.min(near ? PITCH_MAX : LIFT_MAX, PITCH_MAX - pitch));
    let cov = 0;
    const test = (p, full) => {
      let b = this._sightClear(p, v, ty) ? 0 : 1;
      if (!near || (b && !full)) return b;
      cov = this._coverFrac(p, v, ty);
      b += cov;
      if (b && !full) return b;
      // (the wall beyond the target only close in, as before: a mountain
      // range beyond a mid view is landscape)
      return v.dist < 16 ? b + Math.max(0, this._wallFrac(p, v, ty) - 0.3) : b;
    };
    const out = this._liftOut || (this._liftOut = {});
    this._cfSteep = 0;
    for (let l = 0; l < cap; l += 0.035)
      if (!test(pitch + l, false)) {
        out.lift = l;
        out.ok = true;
        out.bad = out.cov = 0;
        out.steep = near ? this._cfSteep : 0;
        return out;
      }
    out.bad = test(pitch + cap, true);
    // (round 41) the blurred near ground's part of that, for _swing
    out.cov = cov;
    out.lift = cap;
    out.ok = !out.bad;
    out.steep = near ? this._cfSteep : 0;
    return out;
  }
  // (round 35) Past the cap the view turns away from the high side: the yaws
  // round the current one are tried, and the view turns, once, to the nearest
  // that the lift can clear within the cap (failing that, to the one that
  // leaves clearly less terrain in the way). A turn by the player (any change
  // of the goal's yaw from outside) pins the yaw at that spot until the view
  // moves on (4 tiles) or zooms (30%). Returns true when it turned.
  _swing(pitch, c, ty, here, dt) {
    const g = this.goal;
    const h = this._yawHold;
    if (h && (Math.hypot(c.x - h.x, c.z - h.z) > 4 || Math.abs(c.dist / h.dist - 1) > 0.3)) this._yawHold = null;
    this._swingT = (this._swingT || 0) - dt;
    // (only a view spoiled at the cap turns: a hidden target, or terrain
    // past the limits; round 39: past them at all, where it took a tenth
    // over, and views were left 40% blurred hillside; or, round 39, a view
    // that is more than STEEP_MAX cliff face round the target, sharp or not:
    // a sheep at the foot of a cliff was framed against 70% dark rock)
    const spoiled = here.bad > 0.02;
    if ((!spoiled && !(here.steep > STEEP_MAX)) || this._yawHold || (this._swingT > 0 && dt < 1)) return false;
    // (round 41) a followed unit's view never turns in the follow's first
    // FOLLOW_CALM seconds, nor for a cliff in the frame alone, nor before
    // the trouble has lasted HOLD_T (apply has already found that sliding
    // in cannot clear it): pressing F turned the view 35 degrees by itself
    if (this._followed() && dt < 1 && (!spoiled || (this._fAge || 0) < FOLLOW_CALM || (this._spoilT || 0) < HOLD_T)) return false;
    // (round 43) nor on a long frame: following, a long frame catches up the
    // position only (LONG_DT)
    if (this._followed() && dt < 1 && ((this._dt || 0) > LONG_DT || this._autoYaw != null)) return false; // (nor while its last turn is still easing round)
    // (round 41) past the close zooms (16 tiles; the cover test now runs to
    // COVER_D) the view turns only as it arrives at a new spot: in live
    // play a mid view is cleared by the lift and the slide in alone, so a
    // pan over the hills never turns it
    if (c.dist >= 16 && dt < 1) return false;
    this._swingT = spoiled ? 0.4 : 1;
    const v = this._swV || (this._swV = {});
    v.x = c.x;
    v.z = c.z;
    v.dist = c.dist;
    // (a cliff in the frame weighs like a lift: a tenth of the frame past a
    // third about as much as 4 degrees)
    const cliff = (st) => 40 * Math.max(0, st - 0.35);
    // (round 41) blurred near ground counts twice: a sharp cliff beyond the
    // target is less of a loss than a blurred one filling the foreground
    const hereCost = (here.ok ? here.lift / DEG : 1000 + 100 * (here.bad + (here.cov || 0))) + cliff(here.steep);
    let best = null,
      bestCost = Infinity;
    for (const off of SWING) {
      v.yaw = c.yaw + off;
      const r = this._liftAt(pitch, v, ty, true);
      const cost = (r.ok ? r.lift / DEG : 1000 + 100 * (r.bad + (r.cov || 0))) + 0.12 * (Math.abs(off) / DEG) + cliff(r.steep);
      if (cost < bestCost && cost < hereCost - 3) {
        bestCost = cost;
        best = off;
      }
    }
    if (best == null) return false;
    g.yaw += best;
    if (dt >= 1) c.yaw = g.yaw;
    else if (this._followed()) this._autoYaw = g.yaw; // (eased round, YAW_RATE)
    this._yawSeen = g.yaw;
    this._swingT = 1.5; // (no second turn straight after)
    return true;
  }
  // (round 39) How far along the line of sight (1 = where it is, down to
  // DOLLY_MIN, never nearer the target than the close follow zoom; or out to
  // DOLLY_MAX) the eye must move for terrain to cover no more of the frame
  // than the limits (_coverFrac); failing that, the share that leaves
  // clearly less covered, or 1.
  // (round 41) The target hidden behind the ground counts as well (a slide
  // in past the hillside clears it), and _kcOk says whether the share
  // returned clears the view.
  _coverDolly(pitch, c, ty = this.target.y) {
    const v = this._dv || (this._dv = {});
    v.x = c.x;
    v.z = c.z;
    v.yaw = c.yaw;
    v.dist = c.dist;
    const over = () => this._coverFrac(pitch, v, ty) + (this._sightClear(pitch, v, ty) ? 0 : 1);
    this._kcOk = true;
    const here = over();
    if (here <= 0.02) return 1;
    const kMin = Math.max(c.dist > 30 ? DOLLY_MID : DOLLY_MIN, Math.min(1, this.closeMin / Math.max(0.1, c.dist)));
    let best = 1,
      bestOver = here - 0.08;
    for (let k = 0.92; k >= kMin - 1e-6; k -= 0.06) {
      v.dist = c.dist * k;
      const o = over();
      if (o <= 0.02) return k;
      if (o < bestOver) {
        bestOver = o;
        best = k;
      }
    }
    this._kcOk = false;
    if (best < 1) return best;
    // nothing in front of the target clears it (the target stands in a
    // cleft, the wall beside it as high as the eye): the eye backs out
    // along the line of sight, up to DOLLY_MAX, until it looks over the wall
    for (let k = 1.15; k <= DOLLY_MAX + 1e-6; k += 0.15) {
      v.dist = c.dist * k;
      const o = over();
      if (o <= 0.02) {
        this._kcOk = true;
        return k;
      }
      if (o < bestOver) {
        bestOver = o;
        best = k;
      }
    }
    return best;
  }
  // (round 41) Ease one of the close camera's own moves toward what the
  // terrain asks for (see NEED_DT): ch 'L' is the lift (trouble when more
  // is needed), 'K' the share of the way the eye slides in (trouble when
  // less). Trouble is answered once it has stood for HOLD_T, eased in at
  // rate 5 and no faster than max per second; the move eases back at rate 2
  // once the trouble has been gone for SETTLE_T. A snap takes it at once.
  _ease(cur, need, dt, snap, ch) {
    const T = this._easeT || (this._easeT = { L: 0, K: 0, Lb: 0, Kb: 0 });
    if (cur == null || snap) {
      T[ch] = T[ch + 'b'] = 0;
      return need;
    }
    const L = ch === 'L';
    const eps = 0.004;
    dt = Math.min(dt, FRAME_MAX); // (round 43: a long frame counts as FRAME_MAX)
    const trouble = L ? need > cur + eps : need < cur - eps;
    const relief = L ? need < cur - eps : need > cur + eps;
    if (trouble) {
      T[ch + 'b'] = 0;
      T[ch] += dt;
      if (T[ch] <= HOLD_T) return cur;
      const max = (L ? LIFT_RATE : 0.6) * dt;
      const step = (need - cur) * (1 - Math.exp(-dt * 5));
      return cur + Math.max(-max, Math.min(max, step));
    }
    T[ch] = 0;
    if (!relief) {
      T[ch + 'b'] = 0;
      return cur;
    }
    T[ch + 'b'] += dt;
    if (T[ch + 'b'] <= SETTLE_T) return cur;
    return cur + (need - cur) * (1 - Math.exp(-dt * 2));
  }
  // Where a creature or craft is drawn this frame: between its last two
  // ticks (px, pz -> x, z) by the share of the next tick already run, as
  // UnitRenderer and FleetRenderer interpolate it.
  _drawnAt(f) {
    const g = this.game;
    const out = this._dAt || (this._dAt = { x: 0, z: 0 });
    out.x = f.x;
    out.z = f.z;
    const px = f.px,
      pz = f.pz;
    // (FleetRenderer draws a paused craft at its tick; UnitRenderer keeps a
    // creature at the share of the tick run when the game paused)
    const craft = f.cls != null || f.def?.cls != null;
    if (px == null || pz == null || (craft && g.paused) || Math.abs(px - f.x) + Math.abs(pz - f.z) > 2) return out;
    const a = Math.min(1, Math.max(0, (g._acc || 0) / ((craft ? g.simStep : g.units?.tickDt) || 1 / 15)));
    out.x = px + (f.x - px) * a;
    out.z = pz + (f.z - pz) * a;
    return out;
  }
  // The followed creature or craft, when there is one to aim at.
  _followed() {
    const f = this.follow;
    return f && f.alive !== false && f.x != null ? f : null;
  }
  apply() {
    const c = this.cur;
    const W = this.game.world;
    const dt = Math.max(0, Math.min(1, this._dt || 0));
    const f = this._followed();
    // the height to aim at: following, the unit's own height (its surface, or
    // its altitude for craft) plus its chest, so it sits at the middle of the
    // view at every zoom; otherwise the ground under the target
    let aim;
    if (f) {
      const y0 = f.y ?? W.surfaceAt(f.x, f.z);
      const bh = this.game.picker?.bodyHeight ? this.game.picker.bodyHeight(f) : 0.18;
      aim = y0 + bh * 0.6;
    } else {
      const ground = Math.max(0, W.heightAt(c.x, c.z));
      // close in, the target sits on the ground itself (round 25: at 60% of the
      // ground height the closest zoom looked at a point inside a hill); farther
      // out it eases back to 60%, which keeps the far views steady
      const kG = c.dist <= 20 ? 1 : c.dist >= 40 ? 0.6 : 1 - (0.4 * (c.dist - 20)) / 20;
      aim = ground * kG;
    }
    // ease the height by elapsed time, not per frame (round 27: at a low frame
    // rate the old 8%-per-frame ease lagged far behind the followed unit, who
    // drifted to the bottom of the screen behind the tray); following eases faster
    const kY = 1 - Math.exp(-dt * (f ? 10 : 5));
    this._groundY = this._groundY == null ? aim : this._groundY + (aim - this._groundY) * kY;
    this.target.set(c.x, this._groundY, c.z);
    let pitch = this.pitchFor(c.dist);
    // (a turn of the view from outside: the player's own, see _swing)
    if (this._yawSeen !== this.goal.yaw) {
      this._yawSeen = this.goal.yaw;
      this._yawHold = { x: c.x, z: c.z, dist: c.dist };
    }
    // close in, raise the pitch until the line of sight clears the terrain
    // (rises quickly, settles back slowly); up close (under 16 tiles) also
    // while a slope near the eye covers the lower frame (round 31) or a wall
    // beyond the target fills the upper frame (round 33). (round 35) The lift
    // stops at LIFT_MAX and PITCH_MAX; past that the view turns (_swing).
    // (round 39) Close in, a frame covered by near terrain may lift past
    // LIFT_MAX to PITCH_MAX, and what neither the lift nor a turn clears the
    // eye slides in past (_coverDolly).
    // (round 41) the age of the follow, for its calm start
    if (f !== this._fRef) {
      this._fRef = f;
      this._fAge = 0;
    } else this._fAge = (this._fAge || 0) + dt;
    const snap = dt >= 1;
    // (round 41) the near-terrain test runs under COVER_D, and under
    // COVER_DP when a pitch was asked for (it ran under 16 only: views at
    // 16-23 tiles, or pitched at 16, were a third blurred mountainside)
    const coverOn = c.dist < COVER_D || (this.manualPitch != null && c.dist < COVER_DP);
    if (coverOn) {
      const ty = this.target.y;
      // what the terrain asks for, worked out at most every NEED_DT (see
      // NEED_DT): the lift, and the share of the way to slide in
      const N = this._need || (this._need = { lift: 0, kc: 1, t: 0, acc: 0, fresh: true });
      N.t -= dt;
      N.acc += dt;
      if (snap || N.fresh || N.t <= 0) {
        const ndt = snap ? 1 : N.acc;
        N.t = NEED_DT;
        N.acc = 0;
        let r = this._liftAt(pitch, c, ty, true);
        let kc = 1;
        const spoiled = r.bad > 0.02;
        this._spoilT = spoiled ? (this._spoilT || 0) + Math.min(ndt, FRAME_MAX) : 0;
        // following, the eye first tries to slide in past what spoils the
        // view; the view turns only when that cannot clear it (_swing);
        // otherwise the round-35 order: turn, then slide
        let turn = true;
        if (f && spoiled && !snap) {
          kc = this._coverDolly(pitch + r.lift, c, ty);
          turn = !this._kcOk;
        }
        if (turn && this._swing(pitch, c, ty, r, ndt)) r = this._liftAt(pitch, c, ty, true);
        if (turn) kc = this._coverDolly(pitch + r.lift, c, ty);
        N.lift = r.lift;
        N.kc = kc;
        N.fresh = false;
      }
      this._lift = this._ease(this._lift, N.lift, dt, snap, 'L');
      pitch = Math.min(Math.max(PITCH_MAX, pitch), pitch + this._lift);
    } else {
      this._lift = 0;
      if (this._need) this._need.fresh = true;
    }
    const horiz = Math.cos(pitch) * c.dist;
    const cam = this.camera;
    cam.position.set(
      c.x + Math.sin(c.yaw) * horiz,
      this.target.y + Math.sin(pitch) * c.dist,
      c.z + Math.cos(c.yaw) * horiz,
    );
    // close to the ground on a slope, keep the camera above the hillside
    // behind it: (round 35) it slides in along the line of sight, keeping its
    // pitch, to the first point clear of the ground (raising it straight up
    // turned the view steeply down); only when no point within about two
    // thirds of the way is clear does it rise
    if (coverOn) {
      const W = this.game.world;
      const T = this.target,
        P = cam.position;
      const room = (k) => {
        const x = T.x + (P.x - T.x) * k,
          z = T.z + (P.z - T.z) * k;
        const hx = Math.min(W.w - 1, Math.max(0, x)),
          hz = Math.min(W.h - 1, Math.max(0, z));
        return T.y + (P.y - T.y) * k - (Math.max(0, W.heightAt(hx, hz)) + 0.8);
      };
      let k = 1;
      if (room(1) < 0) {
        let j = 0.95;
        while (j > 0.4 && room(j) < 0) j -= 0.05;
        if (j > 0.4) k = j;
      }
      // (the eye kept out of the ground: in at once, back out slowly)
      if (this._kRoom == null || k < this._kRoom || snap) this._kRoom = k;
      else this._kRoom += (k - this._kRoom) * (1 - Math.exp(-Math.min(dt, FRAME_MAX) * 2.5));
      // (round 39) terrain still covering the frame at the pitch and yaw
      // the view settled on (no turn clears it, or the player holds the
      // yaw): the eye slides in along the line of sight, past the slope.
      // (round 41) Eased as the lift is (_ease), worked out with it.
      this._kc = this._ease(this._kc, this._need ? this._need.kc : 1, dt, snap, 'K');
      this._dolly = Math.min(this._kRoom, this._kc);
      if (Math.abs(this._dolly - 1) > 0.001) P.set(T.x + (P.x - T.x) * this._dolly, T.y + (P.y - T.y) * this._dolly, T.z + (P.z - T.z) * this._dolly);
      const hx = Math.min(W.w - 1, Math.max(0, P.x)),
        hz = Math.min(W.h - 1, Math.max(0, P.z));
      const floor = Math.max(0, W.heightAt(hx, hz)) + 0.8;
      if (P.y < floor) P.y = floor;
    } else this._dolly = this._kc = this._kRoom = null;
    if (this.shake > 0) {
      const s = this.shake * 0.35 * Math.min(1, c.dist / 40);
      const t = this._shakeT * 40;
      cam.position.x += Math.sin(t * 1.3) * s;
      cam.position.y += Math.sin(t * 1.7 + 1) * s * 0.6;
      cam.position.z += Math.sin(t * 1.1 + 2) * s;
    }
    cam.lookAt(this.target);
    cam.near = Math.max(c.dist < 5 ? 0.06 * c.dist : 0.3, c.dist * 0.02);
    cam.far = c.dist * 6 + 600;
    this._frame(cam, dt, f);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    // the close-zoom cutaway through buildings (see CAM_CUT)
    CAM_CUT.uCut.value = 1 - THREE.MathUtils.smoothstep(c.dist, CUT_NEAR, CUT_FAR);
    CAM_CUT.uCutD.value = cam.position.distanceTo(this.target);
    CAM_CUT.uCutTan.value = Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2);
    CAM_CUT.uCamW.value.copy(cam.matrixWorld);
    CAM_CUT.uCutT.value.copy(this.target);
    this._cutaway(cam, dt, f);
  }

  // Frame a followed unit at the middle of the screen area the HUD leaves
  // visible (below the top bar, above the tray or the phone's sheet, beside
  // the inspector), by sliding the projection window: the camera still looks
  // straight at the unit, only the picture shifts. Eased; none when not following.
  _frame(cam, dt, f) {
    let tx = 0,
      ty = 0;
    const r = this.viewRect;
    const W = innerWidth,
      H = innerHeight;
    if (f && r && W > 0 && H > 0) {
      // the visible area's middle against the screen's, in px (capped, so a
      // big panel never pushes the view far off)
      tx = THREE.MathUtils.clamp(W / 2 - (r.left + r.right) / 2, -W * 0.25, W * 0.25);
      ty = THREE.MathUtils.clamp(H / 2 - (r.top + r.bottom) / 2, -H * 0.3, H * 0.3);
    }
    const o = this._vOff;
    const k = 1 - Math.exp(-dt * 6);
    o.x += (tx - o.x) * k;
    o.y += (ty - o.y) * k;
    if (Math.abs(o.x) < 0.5 && Math.abs(o.y) < 0.5 && !tx && !ty) {
      o.x = o.y = 0;
      if (cam.view && cam.view.enabled) cam.clearViewOffset();
      return;
    }
    if (W > 0 && H > 0) cam.setViewOffset(W, H, o.x, o.y, W, H);
  }

  // Which buildings stand between the eye and the target (CAM_CUT). A few
  // sight lines (to the target, to points round it a quarter of the
  // half-frame away, and to the followed unit's head and feet) are stepped
  // through the building grid; a building whose box (footprint by an
  // estimated height) holds a step is cut, unless it holds the target itself.
  _cutaway(cam, dt, f) {
    const A = this._cutA;
    // (round 37) buildings are cut only past half the overall strength (14.5
    // tiles), whole: a building's own share eases in and out, so a camera
    // held between 12 and 17 tiles never leaves one part faded
    const on = CAM_CUT.uCut.value > 0.5;
    // building id -> the lowest point of a sight line inside its box
    const hitNow = new Map();
    const g = this.game;
    const W = g.world;
    const civ = g.civ;
    if (on && civ?._bById && W.building) {
      const T = this.target;
      const E = cam.position;
      const tb = this._bAt(T.x, T.z);
      const rr = 0.25 * CAM_CUT.uCutD.value * CAM_CUT.uCutTan.value;
      const ex = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0).multiplyScalar(rr);
      const ey = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1).multiplyScalar(rr);
      const ends = [
        [T.x, T.y, T.z],
        [T.x + ex.x, T.y + ex.y, T.z + ex.z],
        [T.x - ex.x, T.y - ex.y, T.z - ex.z],
        [T.x + ey.x, T.y + ey.y, T.z + ey.z],
      ];
      if (f) {
        const fy = f.y ?? W.surfaceAt(f.x, f.z);
        const bh = g.picker?.bodyHeight ? g.picker.bodyHeight(f) : 0.18;
        ends.push([f.x, fy + bh, f.z], [f.x, fy, f.z]);
        // (round 29) the helper line below the target only when the followed
        // unit stands down there on the screen: it cut buildings in the
        // foreground that hid nothing
        const below = ((f.x - T.x) * ey.x + (fy - T.y) * ey.y + (f.z - T.z) * ey.z) / (rr * rr);
        if (below < -0.3) ends.push([T.x - ey.x * 0.6, T.y - ey.y * 0.6, T.z - ey.z * 0.6]);
      }
      // (round 33) and lines to the ground at the bottom of the frame, cutting
      // only what stands in their first half, by the eye: a building close
      // in front of the camera filled the bottom of the frame as a blurred
      // dome (the lines to the target pass over it)
      {
        const tanH = CAM_CUT.uCutTan.value,
          asp = cam.aspect || 1;
        const f = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 2).negate();
        const rx = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0),
          uy = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
        for (const a of [-0.6, 0, 0.6]) {
          const d = f.clone().addScaledVector(rx, a * tanH * asp).addScaledVector(uy, -0.8 * tanH);
          if (d.y > -0.05) continue;
          const t = (E.y - T.y) / -d.y;
          ends.push([E.x + d.x * t, T.y, E.z + d.z * t, 0.5]);
        }
      }
      for (const [x1, y1, z1, tMax = 1] of ends) {
        const L = Math.hypot(x1 - E.x, y1 - E.y, z1 - E.z);
        const n = Math.min(160, Math.ceil(L / 0.2));
        // (stops short of the end, so what stands right at the target is kept)
        for (let i = 1; i < n - 1; i++) {
          const t = i / n;
          if (t > tMax) break;
          const x = E.x + (x1 - E.x) * t,
            y = E.y + (y1 - E.y) * t,
            z = E.z + (z1 - E.z) * t;
          const b = this._bAt(x, z);
          if (!b || b === tb) continue;
          if (y < b.y + this._bHeight(b)) {
            const o = hitNow.get(b.id);
            if (o === undefined || y < o) hitNow.set(b.id, y);
          }
        }
      }
      // (round 35) and, as trees are, any building whose box comes within
      // about two fifths of the target's distance of the eye, anywhere in
      // front of it, is cut down to its footing: a huge tower close beside
      // the camera filled a corner of the frame uncut, and a big building
      // in the foreground filled the frame, blurred
      {
        const nearR = Math.max(1.2, CAM_CUT.uCutD.value * 0.42);
        const fw = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 2).negate();
        const seen = new Set();
        const r = Math.ceil(nearR) + 1;
        const ex = Math.floor(E.x),
          ez = Math.floor(E.z);
        for (let dz = -r; dz <= r; dz++)
          for (let dx = -r; dx <= r; dx++) {
            const b = this._bAt(ex + dx + 0.5, ez + dz + 0.5);
            if (!b || b === tb || seen.has(b.id)) continue;
            seen.add(b.id);
            const y0 = b.y || 0,
              y1 = y0 + this._bHeight(b);
            // the nearest point of its box to the eye
            const px = Math.min(Math.max(E.x, b.tx), b.tx + (b.w || 1)),
              py = Math.min(Math.max(E.y, y0), y1),
              pz = Math.min(Math.max(E.z, b.ty), b.ty + (b.h || 1));
            const qx = px - E.x,
              qy = py - E.y,
              qz = pz - E.z;
            if (Math.hypot(qx, qy, qz) > nearR) continue;
            // (in front of the eye: its box's middle ahead of it)
            const mx = b.tx + (b.w || 1) / 2 - E.x,
              my = (y0 + y1) / 2 - E.y,
              mz = b.ty + (b.h || 1) / 2 - E.z;
            if (mx * fw.x + my * fw.y + mz * fw.z <= 0) continue;
            hitNow.set(b.id, y0);
          }
      }
    }
    const kin = 1 - Math.exp(-dt * 7),
      kout = 1 - Math.exp(-dt * 4);
    for (const id of hitNow.keys()) if (!A.has(id)) A.set(id, 0);
    for (const [id, a] of A) {
      const goal = hitNow.has(id) ? 1 : 0;
      const na = a + (goal - a) * (goal > a ? kin : kout);
      if (na < 0.01 && !goal) A.delete(id);
      else A.set(id, na);
    }
    // the strongest CUT_N plots go to the materials of the banners, staffs,
    // sails and fences (the building models read CAM_CUT.on, every one)
    const list = A.size ? [...A.entries()].sort((p, q) => q[1] - p[1]) : [];
    const boxes = CAM_CUT.uCutBox.value,
      als = CAM_CUT.uCutA.value;
    for (let i = 0; i < CUT_N; i++) {
      const e = list[i];
      const b = e && civ?._bById?.get(e[0]);
      if (!b || b.alive === false) {
        als[i] = 0;
        boxes[i].set(0, 0, -1, -1);
        continue;
      }
      // (the flagpoles and posts before a building stand on its plot; round
      // 37: 0.45 past it reached into the neighbours)
      const m = 0.2;
      boxes[i].set(b.tx - m, b.ty - m, b.tx + (b.w || 1) + m, b.ty + (b.h || 1) + m);
      als[i] = e[1];
    }
  }
  _bAt(x, z) {
    const W = this.game.world;
    const tx = Math.floor(x),
      tz = Math.floor(z);
    if (tx < 0 || tz < 0 || tx >= W.w || tz >= W.h) return null;
    const id = W.building[tz * W.w + tx];
    if (!id) return null;
    const b = this.game.civ._bById.get(id);
    return b && b.alive !== false && !b.gone ? b : null;
  }
  // A building's height in world units, roughly (generous: a little too tall
  // only cuts a building the sight line passes just over).
  _bHeight(b) {
    const def = BUILDING_TYPES[b.type] || {};
    if (def.wall) return 1.2 * BUILDING.scale;
    const t = b.type;
    // (round 35: the vertical farm, the climate tower and the other spires
    // stand as tall as a skyscraper; a monument was set too low at 9)
    const h = TALL.has(t) ? 14 : def.monument ? 11 : def.modern ? 7 : 3.4;
    // (round 33) a building site's frame and scaffold stand up to three
    // design units however far the walls have risen inside them
    // (BuildingRenderer 'frame'): a site judged by its progress alone was
    // missed by the sight lines and left its frame members and posts
    // standing beside the cut
    if (b.constructing) return Math.max(h * Math.max(0.3, b.progress || 0), Math.min(h, 3)) * BUILDING.scale;
    return h * BUILDING.scale;
  }
  resize(w, h) {
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.fitLimit();
  }
}
