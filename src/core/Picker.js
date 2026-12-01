import * as THREE from 'three';
import { SEA_LEVEL } from '../world/constants.js';
import { UNIT, VEHICLE, PICK_PX } from './scale.js';
import { KINDS } from '../sim/fleet/kinds.js';

// (round 25) Inside a building's footprint a creature or vehicle takes the
// click only when its body is within this many CSS pixels of the cursor.
// (round 35) Picker.moverRadius() is the live figure: 16 px with a mouse, 26
// px on a touch screen (a tap 8 px off a person at 30 tiles opened the house
// behind them; a click on a walking person at 25 tiles opened the village).
export const MOVER_PX = 7;
const MOVER_PX_MOUSE = 16;
const MOVER_PX_TOUCH = 26;
// (round 37) where people were in the last moments: a click on a walking
// person at 25 tiles opened the village three rounds running (the person had
// walked on from where the player saw them by the time the click came): the
// people round the camera's target every 60 ms over the last RECENT_MS, and
// as they were in the last RECENT_DRAWN drawn frames however old (software
// GL draws a frame every few seconds while the simulation runs on)
const RECENT_MS = 1200;
const RECENT_DRAWN = 2;
const RECENT_MAX = 24;
const _v = new THREE.Vector3();

// Ray / heightfield intersection against the CPU world data.
export class Picker {
  constructor(game) {
    this.game = game;
    this.ray = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();
    this._recent = [];
    this._recentAt = 0;
  }
  // (round 37) Called on every frame step (Game.frameStep; drawn: the frame
  // is drawn): notes where the people round the camera's target stand as
  // drawn (at most every 60 ms), for moverAt(..., recent).
  noteFrame(drawn = true) {
    const g = this.game;
    const now = performance.now();
    if ((!drawn && now - this._recentAt < 60) || !g.units?.forEachNear) return;
    this._recentAt = now;
    const rig = g.cameraRig;
    const c = rig?.cur;
    if (!c || c.dist > 80) {
      this._recent.length = 0;
      return;
    }
    // (old snapshots go, but never one of the last RECENT_DRAWN drawn frames)
    let nd = 0;
    const keep = [];
    for (let k = this._recent.length - 1; k >= 0; k--) {
      const s = this._recent[k];
      const isDrawn = s.drawn && nd < RECENT_DRAWN;
      if (s.drawn) nd++;
      if ((isDrawn || now - s.t <= RECENT_MS) && keep.length < RECENT_MAX) keep.push(s);
    }
    keep.reverse();
    this._recent = keep;
    const snap = { refs: [], xs: [], zs: [] };
    snap.t = now;
    snap.drawn = drawn;
    g.units.forEachNear(c.x, c.z, Math.min(70, c.dist * 1.3 + 10), (o) => {
      if (o.alive === false || o._hid || o.def?.kind !== 'humanoid' || (o.data && (o.data.inside || o.data.aboard != null)) || snap.refs.length >= 600) return;
      const p = rig._drawnAt ? rig._drawnAt(o) : o;
      snap.refs.push(o);
      snap.xs.push(p.x);
      snap.zs.push(p.z);
    });
    this._recent.push(snap);
  }
  // clientX/clientY in CSS pixels. Returns {x, y, z, tx, ty, water} or null.
  // includeWater: if true, the water surface stops the ray.
  pick(clientX, clientY, includeWater = true) {
    const el = this.game.pipeline.renderer.domElement;
    const rect = el.getBoundingClientRect();
    this.ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    const cam = this.game.cameraRig.camera;
    this.ray.setFromCamera(this.ndc, cam);
    const hit = this.intersect(this.ray.ray, includeWater);
    // world units per CSS pixel at the hit (pickers keep a minimum radius in
    // pixels, so half-size people and cars stay easy to click at any zoom)
    if (hit) {
      const o = this.ray.ray.origin;
      const d = Math.hypot(hit.x - o.x, hit.y - o.y, hit.z - o.z);
      hit.px = (2 * d * Math.tan(((cam.fov || 38) * Math.PI) / 360)) / Math.max(1, rect.height);
      // the cursor itself, for screen-space tie-breaks (a person beside a building)
      hit.sx = clientX;
      hit.sy = clientY;
    }
    return hit;
  }
  // Screen point (CSS px) of a world position, or null when behind the camera.
  project(x, y, z) {
    const cam = this.game.cameraRig.camera;
    const rect = this.game.pipeline.renderer.domElement.getBoundingClientRect();
    _v.set(x, y, z).project(cam);
    if (_v.z > 1 || _v.z < -1) return null;
    return [rect.left + (_v.x * 0.5 + 0.5) * rect.width, rect.top + (-_v.y * 0.5 + 0.5) * rect.height];
  }
  // Height of a creature or craft's body in world units. (A creature's runs
  // at about a third of the drawn figure, def.size already holding the
  // world's creature factor; the pin, the follow camera and the focus blur
  // are tuned to it. The picker itself hit-tests drawnHeight.)
  bodyHeight(o) {
    if (o.def?.cls || o.cls) return 0.5 * VEHICLE.rel * Math.max(0.6, o.def?.size || 1);
    return (o.def?.height ?? 0.6) * UNIT.scale * (o.scale || 1) * (o.def?.size || 1);
  }
  // (round 43) The height of a creature's figure as the unit renderer draws
  // it this frame: its design height times def.size (which holds the
  // creature factor), its own scale, the renderer's far-zoom boost, and a
  // child's smaller size; a craft's body as bodyHeight. bodyHeight is about
  // a third of the drawn person, so a click on a person's head or hat at
  // the closest zoom missed them.
  drawnHeight(o) {
    if (o.def?.cls || o.cls) return this.bodyHeight(o);
    const def = o.def || {};
    const boost = def.kind === 'monster' ? 1 + ((this.game.unitRenderer?.boost || 1) - 1) * 0.35 : this.game.unitRenderer?.boost || 1;
    const child = o.age != null && def.maturity > 0 && o.age < def.maturity ? 1 - o.age / def.maturity : 0;
    const shrink = def.kind === 'humanoid' ? 1 - 0.42 * child : child > 0 ? 1 - 0.5 * Math.pow(child, 0.8) : 1;
    return (def.height ?? 0.6) * (o.scale || 1) * (def.size || UNIT.scale) * boost * shrink;
  }
  // (round 35) How near (CSS px) to a person's or vehicle's body on screen a
  // click or tap still takes it before a building or a village does: a finger
  // needs more room than a mouse.
  moverRadius() {
    const root = this.game.ui?.root;
    const touch = !!root?.classList?.contains('is-touch') || (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);
    return touch ? MOVER_PX_TOUCH : MOVER_PX_MOUSE;
  }
  // (round 35) The creature or craft whose body on screen lies nearest the
  // cursor, within rPx: {kind, ref, px}, or null. People, the fleet's land
  // and sea craft and the street cars, where they are drawn this frame.
  // (round 37) recent: with none there now, a person drawn within rPx of the
  // cursor in the last few frames (noteFrame) still counts.
  moverAt(hit, rPx = this.moverRadius(), recent = false) {
    if (!hit || hit.sx == null) return null;
    const g = this.game;
    const R = Math.min(4, (hit.px || 0.05) * rPx * 1.6 + 0.8);
    let best = null,
      bd = rPx;
    const consider = (o, kind) => {
      const d = this.moverPx(o, hit.sx, hit.sy);
      if (d < bd) {
        bd = d;
        best = { kind, ref: o, px: d };
      }
    };
    const F = g.fleet;
    for (const v of F?.list || []) {
      if (!v.alive || v.state === 'sinking' || v.cls === 'air' || v.cls === 'space' || v.garaged) continue;
      if (Math.abs(v.x - hit.x) > R || Math.abs(v.z - hit.z) > R) continue;
      consider(v, 'vessel');
    }
    for (const c of F?.traffic || []) {
      if (c.gone || Math.abs(c.x - hit.x) > R || Math.abs(c.z - hit.z) > R) continue;
      consider(F.carHandle(c), 'vessel');
    }
    g.units?.forEachNear?.(hit.x, hit.z, R, (o) => {
      if (o.alive === false || o._hid || (o.data && (o.data.inside || o.data.aboard != null))) return;
      consider(o, 'unit');
    });
    if (!best && recent) best = this._recentAt_(hit, rPx, R + 1.5);
    return best;
  }
  // A person drawn within rPx of the cursor in the last few frames, still
  // out and about: {kind: 'unit', ref, px} or null (the newest frame first).
  _recentAt_(hit, rPx, R) {
    const now = performance.now();
    const W = this.game.world;
    let best = null,
      bd = rPx;
    let nd = 0;
    for (let k = this._recent.length - 1; k >= 0; k--) {
      const s = this._recent[k];
      const isDrawn = s.drawn && nd++ < RECENT_DRAWN;
      if (!isDrawn && now - s.t > RECENT_MS) continue;
      for (let j = 0; j < s.refs.length; j++) {
        const o = s.refs[j];
        const x = s.xs[j],
          z = s.zs[j];
        if (Math.abs(x - hit.x) > R || Math.abs(z - hit.z) > R) continue;
        if (o.alive === false || o._hid || (o.data && (o.data.inside || o.data.aboard != null))) continue;
        const y0 = W.surfaceAt(x, z);
        const a = this.project(x, y0, z);
        const b = this.project(x, y0 + this.drawnHeight(o), z);
        if (!a || !b) continue;
        const dx = b[0] - a[0],
          dy = b[1] - a[1];
        const l2 = dx * dx + dy * dy;
        const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((hit.sx - a[0]) * dx + (hit.sy - a[1]) * dy) / l2)) : 0;
        const d = Math.hypot(hit.sx - (a[0] + dx * t), hit.sy - (a[1] + dy * t));
        if (d < bd) {
          bd = d;
          best = { kind: 'unit', ref: o, px: d };
        }
      }
      if (best) return best;
    }
    return null;
  }
  // Distance in CSS px from the cursor (sx, sy) to a creature's or craft's
  // upright body (the segment from its feet to its head on screen), where
  // it is drawn this frame (round 35: a walking person's tick position lags
  // or leads the drawn one by a few pixels).
  moverPx(o, sx, sy) {
    if (o?.x == null || sx == null) return Infinity;
    const W = this.game.world;
    const dp = this.game.cameraRig?._drawnAt ? this.game.cameraRig._drawnAt(o) : o;
    const ox = dp.x,
      oz = dp.z;
    const y0 = o.y ?? W.surfaceAt(ox, oz);
    const a = this.project(ox, y0, oz);
    const b = this.project(ox, y0 + this.drawnHeight(o), oz);
    if (!a || !b) return Infinity;
    const dx = b[0] - a[0],
      dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((sx - a[0]) * dx + (sy - a[1]) * dy) / l2)) : 0;
    return Math.hypot(sx - (a[0] + dx * t), sy - (a[1] + dy * t));
  }
  // The building whose footprint holds (x, z), or null.
  buildingAt(x, z) {
    const g = this.game;
    const W = g.world;
    const tx = Math.floor(x),
      ty = Math.floor(z);
    if (!g.civ?._bById || !W.inBounds?.(tx, ty)) return null;
    const b = g.civ._bById.get(W.building[W.idx(tx, ty)]);
    return b && b.alive !== false ? b : null;
  }
  // (round 25) What a click at this pick selects, cheaply enough for every
  // frame (the hover ring and the pointer cursor): {kind, ref} or null. Uses
  // the same radii as Units.inspect / Fleet.inspect, and the same rule as the
  // inspector: inside a building's footprint a creature or craft wins only
  // within MOVER_PX of the cursor.
  target(hit) {
    if (!hit) return null;
    const g = this.game;
    const pxR = Math.min(2.5, (hit.px || 0) * PICK_PX);
    let mover = null,
      kind = null;
    // vehicles first (they outrank people standing beside them)
    let bd = Infinity;
    for (const v of g.fleet?.list || []) {
      if (!v.alive || v.state === 'sinking' || v.cls === 'air' || v.cls === 'space') continue;
      const dx = v.x - hit.x,
        dz = v.z - hit.z;
      if (Math.abs(dx) > 2.6 || Math.abs(dz) > 2.6) continue;
      const d = Math.hypot(dx, dz);
      const r = Math.max(0.9 * VEHICLE.rel, (v.def?.size || 1) * (v.cls === 'sea' ? 1.1 : 0.9), pxR);
      if (d < r && d < bd) {
        bd = d;
        mover = v;
        kind = 'vessel';
      }
    }
    // (round 33) a street car (fleet.traffic, where it is drawn in its lane)
    // by the same rule as the other half-size craft: the nearer one wins
    const car = g.fleet?.carAt?.(hit.x, hit.z, Math.min(bd, Math.max(0.9 * VEHICLE.rel, KINDS.car.size * 0.9, pxR)));
    if (car) {
      mover = g.fleet.carHandle(car.c);
      kind = 'vessel';
    }
    if (!mover && g.units?.forEachNear) {
      let bs = Infinity;
      g.units.forEachNear(hit.x, hit.z, 2.5, (o, d2) => {
        if (o._hid || (o.data && (o.data.inside || o.data.aboard != null))) return;
        const r = Math.max(0.6 * UNIT.rel + o.def.radius * 1.5, pxR);
        if (d2 > r * r) return;
        const s = d2 / (r * r) - (o.def.kind === 'monster' ? 0.2 : 0);
        if (s < bs) {
          bs = s;
          mover = o;
          kind = 'unit';
        }
      });
    }
    const b = this.buildingAt(hit.x, hit.z);
    if (mover && b && this.moverPx(mover, hit.sx, hit.sy) > this.moverRadius()) mover = null;
    if (mover) return { kind, ref: mover };
    // (round 35) a person or vehicle within the touch radius of the cursor
    // on screen comes before the building under it
    const near = this.moverAt(hit);
    if (near) return { kind: near.kind, ref: near.ref };
    if (b) return { kind: 'building', ref: b };
    return null;
  }
  intersect(ray, includeWater = true) {
    const world = this.game.world;
    const o = ray.origin,
      d = ray.direction;
    const surf = (x, z) => (includeWater ? Math.max(world.heightAt(x, z), SEA_LEVEL) : world.heightAt(x, z));
    // start where the ray enters the world's vertical slab
    let t = 0;
    const topY = 30;
    if (o.y > topY && d.y < 0) t = (o.y - topY) / -d.y;
    const maxT = t + 3000;
    let step = 0.4;
    let prevT = t;
    let prevAbove = true;
    for (; t < maxT; t += step) {
      const x = o.x + d.x * t,
        y = o.y + d.y * t,
        z = o.z + d.z * t;
      if (y < -20) break;
      const inside = x >= 0 && z >= 0 && x <= world.w && z <= world.h;
      const above = !inside || y > surf(x, z);
      if (!above && prevAbove) {
        // bisection refine
        let a = prevT,
          b = t;
        for (let k = 0; k < 18; k++) {
          const m = (a + b) / 2;
          const mx = o.x + d.x * m,
            my = o.y + d.y * m,
            mz = o.z + d.z * m;
          if (my > surf(mx, mz)) a = m;
          else b = m;
        }
        const x2 = o.x + d.x * b,
          z2 = o.z + d.z * b;
        const tx = Math.floor(x2),
          ty = Math.floor(z2);
        return {
          x: x2,
          y: surf(x2, z2),
          z: z2,
          tx: world.clampTx(tx),
          ty: world.clampTy(ty),
          water: world.heightAt(x2, z2) < SEA_LEVEL,
        };
      }
      prevAbove = above;
      prevT = t;
      step = Math.min(2.0, 0.25 + t * 0.004);
    }
    // fall back to the sea plane
    if (d.y < 0) {
      const tt = (o.y - SEA_LEVEL) / -d.y;
      const x = o.x + d.x * tt,
        z = o.z + d.z * tt;
      if (x >= 0 && z >= 0 && x < world.w && z < world.h)
        return { x, y: SEA_LEVEL, z, tx: Math.floor(x), ty: Math.floor(z), water: true };
    }
    return null;
  }
}
